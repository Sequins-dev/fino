/**
 * internal:archive/tar — POSIX ustar/PAX and GNU long-name tar binary codec
 * (`TarCodec`, `TarHeaderDecoder`).
 *
 * Provides symmetric tar parsing and serialization alongside the incremental
 * `TarHeaderDecoder` shared by buffered `Archive` and streaming tar readers.
 *
 * Learn more:
 * - POSIX pax/tar format: https://pubs.opengroup.org/onlinepubs/9699919799/utilities/pax.html
 *
 * @internal
 */
import { concatBytes } from 'fino:bytes';
import { normalizedArchivePath } from './extract.ts';
import {
  DEFAULT_DIR_MODE,
  DEFAULT_MODE,
  MAX_DECOMPRESSED_BYTES,
  ZIP_METHOD_STORE,
  type ArchiveKind,
  type LoadedArchiveEntry,
} from './zip.ts';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// Bound on one GNU long-name or PAX extended header's data.
const MAX_TAR_EXTENSION_BYTES = 1024 * 1024;
// Typeflags: '0'/NUL file, '1' hardlink, '2' symlink, '3'/'4' devices, '5'
// directory, '6' FIFO, '7' contiguous file, 'K'/'L' GNU long link/name, 'S'
// GNU sparse, 'g'/'x' PAX global/per-file headers.
const TAR_LINK_OR_DEVICE = new Set([49, 50, 51, 52, 54]);
const TAR_EXTENSIONS = new Set([75, 76, 103, 120]);

/**
 * One decoded tar entry header; `skip` marks link and device entries that are
 * never extracted. `rawName` is the path as stored, before normalization.
 */
export interface TarHeader {
  name: string;
  rawName: string;
  kind: ArchiveKind | 'skip';
  size: number;
  mode: number;
  mtime: Date | null;
}

/** A header whose data extends the next entry (GNU long names, PAX records). */
export interface TarExtensionHeader {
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
  let value = 0;
  let hasDigit = false;
  let sawTerminator = false;
  const end = offset + length;
  for (let i = offset; i < end; i++) {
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
    hasDigit = true;
    value = value * 8 + (byte - 48);
    if (!Number.isSafeInteger(value)) {
      throw new Error(`Invalid tar archive: ${field} contains an invalid octal value`);
    }
  }
  return hasDigit ? value : 0;
}

/** Whether the 512-byte block starting at `offset` is all zero bytes (EOF marker). */
export function isZeroBlock(bytes: Uint8Array, offset: number): boolean {
  const byteOffset = bytes.byteOffset + offset;
  if ((byteOffset & 3) === 0 && offset + 512 <= bytes.byteLength) {
    const u32 = new Uint32Array(bytes.buffer, byteOffset, 128);
    for (let i = 0; i < 128; i += 4) {
      if ((u32[i]! | u32[i + 1]! | u32[i + 2]! | u32[i + 3]!) !== 0) return false;
    }
    return true;
  }
  const end = offset + 512;
  for (let i = offset; i < end; i += 4) {
    if ((bytes[i]! | bytes[i + 1]! | bytes[i + 2]! | bytes[i + 3]!) !== 0) return false;
  }
  return true;
}

/** Return the trailing zero-padding bytes needed to align `size` to a 512-byte block. */
export function tarPadding(size: number): number {
  return (512 - (size % 512)) % 512;
}

function paxNumber(value: string, key: string, integer: boolean): number {
  const pattern = integer ? /^\d+$/ : /^-?\d+(?:\.\d+)?$/;
  const parsed = Number(value);
  if (
    !pattern.test(value) ||
    !Number.isFinite(parsed) ||
    (integer && !Number.isSafeInteger(parsed))
  ) {
    throw new Error(`Invalid tar archive: PAX ${key} '${value}' is not a valid number`);
  }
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
    const length = Number(textDecoder.decode(data.subarray(offset, space)));
    const end = offset + length;
    if (
      !Number.isSafeInteger(length) ||
      length <= 0 ||
      end > data.byteLength ||
      data[end - 1] !== 10
    ) {
      throw new Error('Invalid tar archive: malformed PAX record');
    }
    const record = textDecoder.decode(data.subarray(space + 1, end - 1));
    const equals = record.indexOf('=');
    if (equals <= 0) throw new Error('Invalid tar archive: malformed PAX record');
    records.push([record.slice(0, equals), record.slice(equals + 1)]);
    offset = end;
  }
  return records;
}

/**
 * Decodes tar headers in order, folding GNU long-name and PAX extended
 * headers into the entry that follows them. Both the buffered and streaming
 * readers drive one decoder, so they accept exactly the same archives.
 */
export class TarHeaderDecoder {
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
    const name = textDecoder.decode(bytes.subarray(offset, offset + 100)).replace(/\0.*$/s, '');
    const prefix = textDecoder
      .decode(bytes.subarray(offset + 345, offset + 500))
      .replace(/\0.*$/s, '');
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
    if (TAR_LINK_OR_DEVICE.has(typeFlag)) {
      return { name: fullName, rawName, kind: 'skip', size, mode, mtime };
    }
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
      this.#pending.path = textDecoder.decode(data).replace(/\0.*$/s, '');
      return;
    }
    // Global PAX headers and long link names change nothing that is read.
    if (typeFlag !== 120) return;
    for (const [key, value] of parsePaxRecords(data)) {
      if (key === 'path') this.#pending.path = value;
      else if (key === 'size') this.#pending.size = paxNumber(value, 'size', true);
      else if (key === 'mtime') {
        this.#pending.mtime = new Date(Math.round(paxNumber(value, 'mtime', false) * 1e3));
      } else if (key.startsWith('GNU.sparse.')) this.#pending.sparse = true;
    }
  }
}

/** One PAX record, whose decimal length prefix counts itself. */
function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  const bytes = textEncoder.encode(body).byteLength;
  let length = bytes + 1;
  while (String(length).length + bytes !== length) length = String(length).length + bytes;
  return `${length}${body}`;
}

/** Split a long name into a ustar prefix (<= 155 bytes) and name (<= 100 bytes). */
function ustarSplit(nameBytes: Uint8Array): [Uint8Array, Uint8Array] | null {
  for (let i = nameBytes.byteLength - 1; i > 0; i--) {
    if (nameBytes[i] !== 47) continue;
    if (nameBytes.byteLength - i - 1 > 100) break;
    if (i <= 155 && i < nameBytes.byteLength - 1) {
      return [nameBytes.subarray(0, i), nameBytes.subarray(i + 1)];
    }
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
export function tarHeaders(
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
  if (nameBytes.byteLength <= 100) {
    return [ustarHeader(nameBytes, null, typeFlag, size, entryMode, mtime)];
  }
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

/**
 * Symmetric codec for parsing and serializing POSIX ustar / PAX / GNU tar
 * archives.
 *
 * Mirrors `ZipCodec` so buffered `Archive` and streaming tar readers/writers
 * share one consistent header and block codec.
 *
 * @internal
 */
export class TarCodec {
  readonly #maxEntryBytes: number;

  constructor(options: { maxEntryBytes?: number } = {}) {
    this.#maxEntryBytes = options.maxEntryBytes ?? MAX_DECOMPRESSED_BYTES;
  }

  /** Create a stateful incremental header decoder for streaming tar input. */
  createHeaderDecoder(): TarHeaderDecoder {
    return new TarHeaderDecoder();
  }

  /** Parse a complete tar byte buffer into archive entries. */
  parse(bytes: Uint8Array): LoadedArchiveEntry[] {
    const entries: LoadedArchiveEntry[] = [];
    const decoder = new TarHeaderDecoder();
    let offset = 0;
    while (offset + 512 <= bytes.byteLength) {
      if (isZeroBlock(bytes, offset)) break;
      const header = decoder.header(bytes, offset, this.#maxEntryBytes);
      const dataStart = offset + 512;
      const dataEnd = dataStart + header.size;
      offset = dataEnd + tarPadding(header.size);
      if ('extension' in header) {
        if (dataEnd > bytes.byteLength) {
          throw new Error('Invalid tar archive: truncated extended header');
        }
        decoder.extend(header.extension, bytes.subarray(dataStart, dataEnd));
        continue;
      }
      if (header.kind === 'skip') continue;
      if (dataEnd > bytes.byteLength) {
        throw new Error(`Invalid tar archive: truncated data for '${header.name}'`);
      }
      const payload = bytes.subarray(dataStart, dataEnd);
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

  /** Serialize entries into a complete 512-byte-aligned tar byte buffer. */
  async serialize(entries: LoadedArchiveEntry[]): Promise<Uint8Array> {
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

  /** Encode ustar/PAX header blocks for one entry. */
  encodeHeaders(
    entryName: string,
    kind: ArchiveKind,
    size: number,
    mode: number | null | undefined,
    mtime: Date | number | null | undefined,
  ): Uint8Array[] {
    return tarHeaders(entryName, kind, size, mode, mtime);
  }

  /** Padding bytes needed after a payload of `size` bytes. */
  padding(size: number): number {
    return tarPadding(size);
  }

  /** Whether the 512-byte block at `offset` is an EOF zero block. */
  isZeroBlock(bytes: Uint8Array, offset: number): boolean {
    return isZeroBlock(bytes, offset);
  }
}

const defaultTarCodec = new TarCodec();

/** Parse a complete tar byte buffer using the default `TarCodec`. */
export function parseTar(bytes: Uint8Array): LoadedArchiveEntry[] {
  return defaultTarCodec.parse(bytes);
}

/** Serialize entries into a complete tar archive using the default `TarCodec`. */
export function serializeTar(entries: LoadedArchiveEntry[]): Promise<Uint8Array> {
  return defaultTarCodec.serialize(entries);
}
