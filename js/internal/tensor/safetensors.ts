/**
 * internal:tensor/safetensors — tensor-layer adapter over `fino:format/safetensors`.
 *
 * Composes the generic safetensors binary codec (`fino:format/safetensors`)
 * with `fino:tensor`'s narrower dtype set, `MAX_RANK` limit, and `bool` value
 * validation. It creates no tensors and touches no device or file;
 * `internal:tensor/io` and `internal:tensor/checkpoint` build on it.
 *
 * @internal
 */
import {
  DEFAULT_MAX_HEADER_BYTES,
  MAX_TENSORS,
  METADATA_KEY,
  PREFIX_BYTES,
  SafetensorsError,
  checkFileSize,
  checkMetadata,
  headerLength,
  isWellFormed,
  layout as formatLayout,
  parseHeader as parseFormatHeader,
  type SafetensorsDType,
  type SafetensorsErrorCode,
  type SafetensorsLimits,
} from 'fino:format/safetensors';
import { DTYPES, dtypeInfo, type DType } from 'internal:tensor/dtype';
import { MAX_RANK } from 'internal:tensor/shape';

export {
  DEFAULT_MAX_HEADER_BYTES,
  MAX_TENSORS,
  METADATA_KEY,
  PREFIX_BYTES,
  SafetensorsError,
  checkFileSize,
  checkMetadata,
  headerLength,
  isWellFormed,
  type SafetensorsErrorCode,
  type SafetensorsLimits,
};

/** Each fino:tensor dtype's safetensors name. */
export const SAFETENSORS_DTYPE_NAMES: Readonly<Record<DType, SafetensorsDType>> = Object.freeze({
  f64: 'F64',
  f32: 'F32',
  f16: 'F16',
  bf16: 'BF16',
  i64: 'I64',
  i32: 'I32',
  u8: 'U8',
  bool: 'BOOL',
});

const DTYPE_BY_NAME = new Map<SafetensorsDType, DType>(
  DTYPES.map((dtype) => [SAFETENSORS_DTYPE_NAMES[dtype], dtype]),
);

const SUPPORTED_NAMES = [...DTYPE_BY_NAME.keys()].join(', ');

/** One tensor the header describes, narrowed to `fino:tensor` dtypes. */
export interface SafetensorsEntry {
  readonly name: string;
  readonly dtype: DType;
  readonly shape: readonly number[];
  /** The first byte, relative to the start of the data section. */
  readonly begin: number;
  /** One past the last byte, relative to the start of the data section. */
  readonly end: number;
}

/** A validated header narrowed to `fino:tensor` dtypes. */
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

function toTensorDType(label: string, dtype: SafetensorsDType): DType {
  const mapped = DTYPE_BY_NAME.get(dtype);
  if (mapped !== undefined) return mapped;
  throw new SafetensorsError(
    'dtype',
    `${label} has dtype ${dtype}, which fino:tensor cannot hold; it holds ${SUPPORTED_NAMES}`,
  );
}

/**
 * Validate the `header` bytes of a file of `byteLength` bytes and narrow its
 * entries to dtypes and ranks supported by `fino:tensor`.
 */
export function parseHeader(header: Uint8Array, byteLength: number): SafetensorsHeader {
  const parsed = parseFormatHeader(header, byteLength);
  const entries = parsed.entries.map((entry) => {
    const label = `tensor ${JSON.stringify(entry.name)}`;
    const dtype = toTensorDType(label, entry.dtype);
    if (entry.shape.length > MAX_RANK) {
      throw new SafetensorsError(
        'shape',
        `${label} has rank ${entry.shape.length}; fino:tensor allows at most ${MAX_RANK}`,
      );
    }
    return Object.freeze({
      name: entry.name,
      dtype,
      shape: entry.shape,
      begin: entry.begin,
      end: entry.end,
    });
  });
  return Object.freeze({
    entries: Object.freeze(entries),
    metadata: parsed.metadata,
    dataStart: parsed.dataStart,
  });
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

/**
 * Lay out `descriptions` and `metadata` as a safetensors header using
 * `fino:format/safetensors`.
 */
export function layout(
  descriptions: readonly SafetensorsDescription[],
  metadata: Readonly<Record<string, string>> | undefined,
): SafetensorsLayout {
  const plan = formatLayout(
    descriptions.map(({ name, dtype, shape }) => {
      // Validate dtype through dtypeInfo so invalid runtime dtypes fail as TypeError.
      dtypeInfo(dtype);
      return { name, dtype: SAFETENSORS_DTYPE_NAMES[dtype], shape };
    }),
    metadata,
  );
  const entries = plan.entries.map((entry) =>
    Object.freeze({
      name: entry.name,
      dtype: DTYPE_BY_NAME.get(entry.dtype)!,
      shape: entry.shape,
      begin: entry.begin,
      end: entry.end,
    }),
  );
  return Object.freeze({
    header: plan.header,
    entries: Object.freeze(entries),
    dataStart: plan.dataStart,
    byteLength: plan.byteLength,
  });
}
