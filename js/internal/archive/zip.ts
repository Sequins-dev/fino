/**
 * internal:archive/zip — ZIP archive binary format codec (`ZipCodec`).
 *
 * Implements PKWARE ZIP local file header, central directory, and EOCD
 * parsing and serialization, DOS timestamp conversion, store/deflate-raw
 * payload decompression with CRC-32 and size verification, and header-block
 * builders reused by both buffered `Archive` and streaming ZIP writers.
 *
 * Learn more:
 * - ZIP APPNOTE: https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT
 *
 * @internal
 */
import { crc32 } from 'fino:bytes/checksum';
import { compress, decompress } from 'fino:compress';
import { normalizedArchivePath } from './extract.ts';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Entry kind stored in archive metadata. */
export type ArchiveKind = 'file' | 'directory';
/** Lazy loader returning uncompressed entry bytes on demand. */
export type ArchiveLoader = () => Promise<Uint8Array>;

/** Internal normalized representation of one archive entry shared by codecs. */
export interface LoadedArchiveEntry {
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

/** Calendar fields decomposed for MS-DOS timestamp encoding. */
export interface DosDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** Packed 16-bit MS-DOS time and date pair. */
export interface DosTimestamp {
  dosTime: number;
  dosDate: number;
}

/** Fields shared by a ZIP local header and its central-directory record. */
export interface ZipRecord {
  nameBytes: Uint8Array;
  method: number;
  dosTime: number;
  dosDate: number;
  crc: number;
  compressedSize: number;
  size: number;
}

export const ZIP_LOCAL_FILE_HEADER = 67324752;
export const ZIP_CENTRAL_FILE_HEADER = 33639248;
export const ZIP_END_OF_CENTRAL_DIR = 101010256;
// General-purpose flags: traditional (bit 0) and strong (bit 6) encryption,
// data descriptor (bit 3), and UTF-8 names (bit 11).
export const ZIP_FLAG_ENCRYPTED = 0x41;
export const ZIP_FLAG_DESCRIPTOR = 0x8;
export const ZIP_FLAG_UTF8 = 0x800;
// "Version made by": host 3 (Unix) in the high byte, so readers honour the
// mode bits in the external attributes; spec version 2.0 in the low byte.
export const ZIP_MADE_BY_UNIX = (3 << 8) | 20;
export const ZIP_METHOD_STORE = 0;
export const ZIP_METHOD_DEFLATE = 8;
export const DEFAULT_MODE = 420;
export const DEFAULT_DIR_MODE = 493;
// Max decompressed bytes per entry, and for a whole in-memory tar.gz payload.
export const MAX_DECOMPRESSED_BYTES = 512 * 1024 * 1024;
export const MAX_TOTAL_DECOMPRESSED_BYTES = 1024 * 1024 * 1024;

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

/** Convert a JS `Date` or epoch ms into a packed MS-DOS `(dosTime, dosDate)` pair. */
export function dateToDos(date: Date | number | null | undefined): DosTimestamp {
  const { year, month, day, hour, minute, second } = getDateParts(date);
  const clampedYear = Math.max(1980, Math.min(2107, year));
  const dosTime = ((hour & 31) << 11) | ((minute & 63) << 5) | (Math.floor(second / 2) & 31);
  const dosDate = (((clampedYear - 1980) & 127) << 9) | ((month & 15) << 5) | (day & 31);
  return { dosTime, dosDate };
}

/** Convert a packed MS-DOS `(dosDate, dosTime)` pair back into a `Date`. */
export function dosToDate(dosDate: number, dosTime: number): Date {
  const year = ((dosDate >> 9) & 127) + 1980;
  const month = ((dosDate >> 5) & 15) - 1;
  const day = dosDate & 31;
  const hour = (dosTime >> 11) & 31;
  const minute = (dosTime >> 5) & 63;
  const second = (dosTime & 31) * 2;
  return new Date(year, Math.max(0, month), Math.max(1, day), hour, minute, second);
}

/** Return the UTF-8 general-purpose flag bit when `nameBytes` contains non-ASCII bytes. */
export function zipNameFlags(nameBytes: Uint8Array): number {
  for (const byte of nameBytes) if (byte > 127) return ZIP_FLAG_UTF8;
  return 0;
}

/** Encode a 30+N byte ZIP local file header. */
export function zipLocalHeader(record: ZipRecord): Uint8Array {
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

/** Encode a 46+N byte ZIP central-directory record. */
export function zipCentralHeader(record: ZipRecord, mode: number, localOffset: number): Uint8Array {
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

/** Encode the 22-byte ZIP End of Central Directory (EOCD) record. */
export function zipEndRecord(
  count: number,
  centralSize: number,
  centralOffset: number,
): Uint8Array {
  const eocd = new Uint8Array(22);
  const view = new DataView(eocd.buffer);
  view.setUint32(0, ZIP_END_OF_CENTRAL_DIR, true);
  view.setUint16(8, count, true);
  view.setUint16(10, count, true);
  view.setUint32(12, centralSize, true);
  view.setUint32(16, centralOffset, true);
  return eocd;
}

/** Encode a ZIP entry name as UTF-8, ensuring trailing `/` on directories. */
export function zipEntryName(name: string, kind: ArchiveKind): Uint8Array {
  return textEncoder.encode(kind === 'directory' && !name.endsWith('/') ? `${name}/` : name);
}

/**
 * Cohesive codec for parsing and serializing PKWARE ZIP archives.
 *
 * Encapsulates EOCD search, central/local header validation, lazy per-entry
 * CRC-checked decompression (store and deflate-raw), and full ZIP archive
 * serialization behind one configurable class (defaulting to
 * `MAX_DECOMPRESSED_BYTES`).
 *
 * @internal
 */
export class ZipCodec {
  readonly #maxDecompressedBytes: number;
  readonly #maxTotalDecompressedBytes: number | undefined;

  constructor(options: { maxDecompressedBytes?: number; maxTotalDecompressedBytes?: number } = {}) {
    this.#maxDecompressedBytes = options.maxDecompressedBytes ?? MAX_DECOMPRESSED_BYTES;
    this.#maxTotalDecompressedBytes = options.maxTotalDecompressedBytes;
  }

  /** Parse a complete ZIP byte buffer into lazy-loaded archive entries. */
  parse(bytes: Uint8Array): LoadedArchiveEntry[] {
    const maxDecompressedBytes = this.#maxDecompressedBytes;
    const maxTotalExtractBytes = this.#maxTotalDecompressedBytes ?? maxDecompressedBytes;
    const maxTotalParsedBytes = this.#maxTotalDecompressedBytes ?? MAX_TOTAL_DECOMPRESSED_BYTES;
    const entries: LoadedArchiveEntry[] = [];
    const localRanges: Array<{ start: number; end: number; name: string }> = [];
    let totalDeclaredBytes = 0;
    let totalExtractedBytes = 0;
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
      const name = textDecoder.decode(nameBytes);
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
      const localEnd = dataOffset + compressedSize;
      localRanges.push({ start: localOffset, end: localEnd, name });
      totalDeclaredBytes += size;
      if (totalDeclaredBytes > maxTotalParsedBytes) {
        throw new Error(
          `Invalid zip archive: cumulative uncompressed size (${totalDeclaredBytes} bytes) ` +
            `exceeds the ${maxTotalParsedBytes}-byte limit`,
        );
      }
      const compressed = bytes.subarray(dataOffset, localEnd);
      const kind: ArchiveKind =
        name.endsWith('/') || ((externalAttrs >>> 16) & 61440) === 16384 ? 'directory' : 'file';
      entries.push({
        name: normalizedArchivePath(name),
        kind,
        size,
        compressedSize,
        mtime: dosToDate(dosDate, dosTime),
        mode:
          (externalAttrs >>> 16) & 65535 ||
          (kind === 'directory' ? DEFAULT_DIR_MODE : DEFAULT_MODE),
        method,
        crc32: crc,
        loader: async () => {
          if (kind === 'directory') return new Uint8Array(0);
          if (method === ZIP_METHOD_STORE) {
            if (size > maxDecompressedBytes) {
              throw new Error(
                `Archive entry '${name}' is ${size} bytes, ` +
                  `exceeding the ${maxDecompressedBytes}-byte limit`,
              );
            }
            if (size > maxTotalExtractBytes - totalExtractedBytes) {
              throw new Error(
                `Archive extraction exceeds the ${maxTotalExtractBytes}-byte cumulative limit`,
              );
            }
            if (compressedSize !== size) {
              throw new Error(`Invalid zip archive: size mismatch for '${name}'`);
            }
            if (crc32(compressed) !== crc) {
              throw new Error(`Invalid zip archive: CRC mismatch for '${name}'`);
            }
            totalExtractedBytes += size;
            return compressed.slice();
          }
          if (method === ZIP_METHOD_DEFLATE) {
            if (size > maxDecompressedBytes) {
              throw new Error(
                `Archive entry '${name}' is ${size} bytes, ` +
                  `exceeding the ${maxDecompressedBytes}-byte limit`,
              );
            }
            const remainingBudget = maxTotalExtractBytes - totalExtractedBytes;
            if (size > remainingBudget) {
              throw new Error(
                `Archive extraction exceeds the ${maxTotalExtractBytes}-byte cumulative limit`,
              );
            }
            let decompressed: Uint8Array;
            try {
              decompressed = decompress(compressed, {
                format: 'deflate-raw',
                maxOutputBytes: Math.min(maxDecompressedBytes, remainingBudget),
                expectedOutputBytes: size,
              });
            } catch (error) {
              if (!(error instanceof RangeError)) throw error;
              throw new Error(`Invalid zip archive: size mismatch for '${name}'`);
            }
            if (crc32(decompressed) !== crc) {
              throw new Error(`Invalid zip archive: CRC mismatch for '${name}'`);
            }
            totalExtractedBytes += decompressed.byteLength;
            return decompressed;
          }
          throw new Error(`Unsupported zip compression method ${method}`);
        },
      });
      offset += 46 + nameLength + extraLength + commentLength;
    }
    const centralEnd = offset;
    localRanges.sort((a, b) => a.start - b.start);
    for (let i = 0; i < localRanges.length; i++) {
      const current = localRanges[i]!;
      if (current.start < centralEnd && current.end > centralOffset) {
        throw new Error(
          `Invalid zip archive: local entry '${current.name}' overlaps central directory`,
        );
      }
      if (i > 0 && current.start < localRanges[i - 1]!.end) {
        throw new Error(
          `Invalid zip archive: overlapping entries '${localRanges[i - 1]!.name}' and '${current.name}'`,
        );
      }
    }
    return entries;
  }

  /** Serialize entries into a complete ZIP archive byte buffer in a single output allocation. */
  async serialize(entries: LoadedArchiveEntry[]): Promise<Uint8Array> {
    const prepared: Array<{
      local: Uint8Array;
      compressed: Uint8Array;
      central: Uint8Array;
    }> = [];
    let localOffset = 0;
    let centralSize = 0;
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
        entry.kind === 'directory'
          ? (entry.mode ?? DEFAULT_DIR_MODE)
          : (entry.mode ?? DEFAULT_MODE);
      const local = zipLocalHeader(record);
      const central = zipCentralHeader(record, mode, localOffset);
      prepared.push({ local, compressed, central });
      localOffset += local.byteLength + compressed.byteLength;
      centralSize += central.byteLength;
    }
    const eocd = zipEndRecord(entries.length, centralSize, localOffset);
    const out = new Uint8Array(localOffset + centralSize + eocd.byteLength);
    let pos = 0;
    for (let i = 0; i < prepared.length; i++) {
      const item = prepared[i]!;
      out.set(item.local, pos);
      pos += item.local.byteLength;
      if (item.compressed.byteLength > 0) {
        out.set(item.compressed, pos);
        pos += item.compressed.byteLength;
      }
    }
    for (let i = 0; i < prepared.length; i++) {
      const central = prepared[i]!.central;
      out.set(central, pos);
      pos += central.byteLength;
    }
    out.set(eocd, pos);
    return out;
  }

  /** Encode a local header for streaming ZIP writers. */
  localHeader(record: ZipRecord): Uint8Array {
    return zipLocalHeader(record);
  }

  /** Encode a central-directory header for streaming ZIP writers. */
  centralHeader(record: ZipRecord, mode: number, localOffset: number): Uint8Array {
    return zipCentralHeader(record, mode, localOffset);
  }

  /** Encode the EOCD trailer for streaming ZIP writers. */
  endRecord(count: number, centralSize: number, centralOffset: number): Uint8Array {
    return zipEndRecord(count, centralSize, centralOffset);
  }

  /** Encode a normalized entry name for ZIP records. */
  entryName(name: string, kind: ArchiveKind): Uint8Array {
    return zipEntryName(name, kind);
  }
}

const defaultZipCodec = new ZipCodec();

/** Parse a complete ZIP byte buffer using the default `ZipCodec`. */
export function parseZip(bytes: Uint8Array): LoadedArchiveEntry[] {
  return defaultZipCodec.parse(bytes);
}

/** Serialize entries into a complete ZIP archive using the default `ZipCodec`. */
export function serializeZip(entries: LoadedArchiveEntry[]): Promise<Uint8Array> {
  return defaultZipCodec.serialize(entries);
}
