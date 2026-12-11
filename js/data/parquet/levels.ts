/**
 * The RLE / bit-packed hybrid used by Parquet for definition and repetition
 * levels and for dictionary indices, plus definition-level packing for flat
 * optional columns.
 *
 * Parquet stores small unsigned integers — nullability levels, list-nesting
 * levels, and dictionary indices — in a hybrid stream of runs. Each run is
 * either an RLE run (one value repeated) or a bit-packed group (eight values
 * packed at a fixed bit width), chosen per run by the encoder. The stream has
 * no self-describing length or value count: both sides must agree on the bit
 * width (derived from the column's max level or dictionary size) and the
 * number of values, which is why every function here takes them explicitly.
 *
 * The writer (`writer.ts`) uses `encodeRleHybrid` for v1/v2 level streams and
 * dictionary indices; the column reader (`column-reader.ts`) mirrors it with
 * `decodeRleHybrid`. `encodeDefinitionLevels` adds the 4-byte length prefix
 * that DATA_PAGE v1 requires around the definition-level block of a flat
 * optional column.
 *
 * ```ts no_run
 * import { ByteReader } from 'fino:bytes/cursor';
 * import {
 *   bitWidthForMax,
 *   encodeRleHybrid,
 *   decodeRleHybrid,
 * } from 'internal:data/parquet/levels';
 *
 * // Definition levels for a flat optional column: 1 = present, 0 = null.
 * const levels = [1, 1, 0, 1, 1, 1, 1, 1, 1, 0];
 * const bitWidth = bitWidthForMax(1);
 * const encoded = encodeRleHybrid(levels, bitWidth);
 *
 * const decoded = decodeRleHybrid(new ByteReader(encoded), bitWidth, levels.length);
 * // decoded deep-equals levels
 * ```
 *
 * Reference: https://parquet.apache.org/docs/file-format/data-pages/encodings/
 * (RLE / bit-packing hybrid).
 *
 * @internal
 */
import { BitReader, BitWriter, type ByteReader, ByteWriter } from 'fino:bytes/cursor';
/**
 * Minimum bit width needed to represent every value in `0..maxValue`.
 *
 * Returns 0 when `maxValue` is 0 — the degenerate width Parquet uses for
 * required columns (max definition level 0), where no level bytes are stored
 * at all. This is the canonical way to derive the `bitWidth` argument for the
 * encode/decode functions in this module: pass the column's max definition or
 * repetition level, or `dictionary.length - 1` for dictionary indices.
 *
 * `maxValue` is treated as an unsigned 32-bit integer; levels and dictionary
 * indices never approach that bound in practice.
 *
 * ```ts no_run
 * import { bitWidthForMax } from 'internal:data/parquet/levels';
 *
 * bitWidthForMax(0);   // 0 — required column, no level stream
 * bitWidthForMax(1);   // 1 — flat optional column
 * bitWidthForMax(3);   // 2 — e.g. optional list of optional values
 * bitWidthForMax(255); // 8 — dictionary with 256 entries
 * ```
 *
 * @internal
 */
export function bitWidthForMax(maxValue: number): number {
  return maxValue === 0 ? 0 : 32 - Math.clz32(maxValue);
}
function writeIntLE(w: ByteWriter, value: number, byteLength: number): void {
  for (let i = 0; i < byteLength; i++) w.writeUint8(value >>> (i * 8));
}
function readIntLE(r: ByteReader, byteLength: number): number {
  let value = 0;
  for (let i = 0; i < byteLength; i++) value |= r.readUint8() << (i * 8);
  return value >>> 0;
}
/**
 * Encode `values` (each in `0..2^bitWidth-1`) as an RLE/bit-packed hybrid run
 * stream.
 *
 * Runs of 8 or more equal values become RLE runs (a varint header followed by
 * the value in `ceil(bitWidth / 8)` little-endian bytes). Everything between
 * such runs is collected into one bit-packed segment, padded with zeros to a
 * multiple of 8 values; the decoder relies on its `count` argument to discard
 * the padding. With `bitWidth` 0 the whole input collapses to a single RLE
 * run header with no value bytes (or an empty array for empty input).
 *
 * The output has no length prefix and no value count — it is the raw run
 * stream. DATA_PAGE v1 wraps it in a 4-byte length prefix (see
 * `encodeDefinitionLevels`); v2 pages record the level-stream byte lengths in
 * the page header; dictionary-index streams get a single leading bit-width
 * byte and run to the end of the page.
 *
 * Values wider than `bitWidth` bits are silently truncated to the low
 * `bitWidth` bits, so callers must size the width with `bitWidthForMax`.
 *
 * ```ts no_run
 * import { encodeRleHybrid, bitWidthForMax } from 'internal:data/parquet/levels';
 *
 * // Dictionary indices into a 5-entry dictionary.
 * const indices = [0, 1, 1, 2, 4, 3, 0, 0, 0, 0, 0, 0, 0, 0];
 * const bytes = encodeRleHybrid(indices, bitWidthForMax(4));
 * // → one bit-packed group for the mixed prefix, one RLE run for the zeros
 * ```
 */
export function encodeRleHybrid(values: ArrayLike<number>, bitWidth: number): Uint8Array {
  const n = values.length;
  const w = new ByteWriter();
  if (bitWidth === 0) {
    // Every value is 0; a single RLE run of the count with no value bytes.
    if (n > 0) w.writeVarUint(n << 1);
    return w.bytes();
  }
  const valueBytes = Math.ceil(bitWidth / 8);
  let i = 0;
  let bpStart = 0;
  let bpEnd = 0;
  const flushBitPacked = () => {
    const len = bpEnd - bpStart;
    if (len === 0) return;
    const numGroups = (len + 7) >>> 3;
    w.writeVarUint((numGroups << 1) | 1);
    packBitsRange(w, values, bpStart, bpEnd, numGroups, bitWidth);
    bpStart = bpEnd;
  };
  while (i < n) {
    const val = values[i]!;
    let runEnd = i + 1;
    while (runEnd < n && values[runEnd] === val) runEnd++;
    const runLen = runEnd - i;
    const bpLen = bpEnd - bpStart;
    if (bpLen === 0) {
      if (runLen >= 8) {
        w.writeVarUint(runLen << 1);
        writeIntLE(w, val, valueBytes);
        bpStart = runEnd;
        bpEnd = runEnd;
      } else {
        bpStart = i;
        bpEnd = runEnd;
      }
    } else {
      // Mid-stream bit-packed runs must end on an 8-value group boundary; only
      // the final run at EOF may zero-pad a partial group.
      const rem = bpLen & 7;
      const need = rem === 0 ? 0 : 8 - rem;
      if (runLen - need >= 8) {
        bpEnd += need;
        flushBitPacked();
        w.writeVarUint((runLen - need) << 1);
        writeIntLE(w, val, valueBytes);
        bpStart = runEnd;
        bpEnd = runEnd;
      } else {
        bpEnd = runEnd;
      }
    }
    i = runEnd;
  }
  flushBitPacked();
  return w.bytes();
}

/**
 * Encode `count` copies of a single constant value as an RLE/bit-packed hybrid
 * stream without materializing a per-element array.
 *
 * @internal
 */
export function encodeRleHybridConstant(
  value: number,
  count: number,
  bitWidth: number,
): Uint8Array {
  if (count === 0) return new Uint8Array(0);
  const w = new ByteWriter();
  if (bitWidth === 0) {
    w.writeVarUint(count << 1);
    return w.bytes();
  }
  const valueBytes = Math.ceil(bitWidth / 8);
  w.writeVarUint(count << 1);
  writeIntLE(w, value, valueBytes);
  return w.bytes();
}

function packBitsRange(
  w: ByteWriter,
  values: ArrayLike<number>,
  start: number,
  end: number,
  numGroups: number,
  bitWidth: number,
): void {
  const padded = numGroups * 8;
  if (bitWidth === 1) {
    let p = start;
    const fullEnd = end - 7;
    while (p < fullEnd) {
      w.writeUint8(
        (values[p]! & 1) |
          ((values[p + 1]! & 1) << 1) |
          ((values[p + 2]! & 1) << 2) |
          ((values[p + 3]! & 1) << 3) |
          ((values[p + 4]! & 1) << 4) |
          ((values[p + 5]! & 1) << 5) |
          ((values[p + 6]! & 1) << 6) |
          ((values[p + 7]! & 1) << 7),
      );
      p += 8;
    }
    if (p < end) {
      let byte = 0;
      for (let b = 0; p < end; b++, p++) byte |= (values[p]! & 1) << b;
      w.writeUint8(byte);
    }
    return;
  }
  if (bitWidth === 2) {
    let p = start;
    const totalEnd = start + padded;
    while (p < totalEnd) {
      const v0 = p < end ? values[p]! & 3 : 0;
      const v1 = p + 1 < end ? values[p + 1]! & 3 : 0;
      const v2 = p + 2 < end ? values[p + 2]! & 3 : 0;
      const v3 = p + 3 < end ? values[p + 3]! & 3 : 0;
      w.writeUint8(v0 | (v1 << 2) | (v2 << 4) | (v3 << 6));
      p += 4;
    }
    return;
  }
  if (bitWidth === 4) {
    let p = start;
    const totalEnd = start + padded;
    while (p < totalEnd) {
      const v0 = p < end ? values[p]! & 15 : 0;
      const v1 = p + 1 < end ? values[p + 1]! & 15 : 0;
      w.writeUint8(v0 | (v1 << 4));
      p += 2;
    }
    return;
  }
  if (bitWidth === 8) {
    let p = start;
    while (p < end) w.writeUint8(values[p++]! & 255);
    const pad = start + padded - end;
    for (let z = 0; z < pad; z++) w.writeUint8(0);
    return;
  }
  if (bitWidth <= 24) {
    const mask = (1 << bitWidth) - 1;
    let acc = 0;
    let bits = 0;
    const totalEnd = start + padded;
    for (let p = start; p < totalEnd; p++) {
      const v = p < end ? values[p]! & mask : 0;
      acc |= v << bits;
      bits += bitWidth;
      while (bits >= 8) {
        w.writeUint8(acc & 255);
        acc >>>= 8;
        bits -= 8;
      }
    }
    if (bits > 0) w.writeUint8(acc & 255);
    return;
  }
  const bits = new BitWriter(w);
  const totalEnd = start + padded;
  for (let p = start; p < totalEnd; p++) {
    bits.write(p < end ? values[p]! : 0, bitWidth);
  }
  bits.flush();
}
/**
 * Decode `count` values from an RLE/bit-packed hybrid run stream at the
 * reader's cursor.
 *
 * Reads run headers until `count` values have been produced, leaving the
 * cursor on the first byte after the stream. Bit-packed groups always encode
 * a multiple of 8 values, so a final group's zero-padding beyond `count` is
 * consumed from the stream but not returned — this is why the caller must
 * supply the exact value count from the page header. With `bitWidth` 0 the
 * result is `count` zeros and no bytes are consumed.
 *
 * Throws if the stream is truncated (the reader runs out of bytes before
 * `count` values are decoded).
 *
 * ```ts no_run
 * import { ByteReader } from 'fino:bytes/cursor';
 * import { decodeRleHybrid, bitWidthForMax } from 'internal:data/parquet/levels';
 *
 * // Definition levels of a v2 data page: numValues entries, one per record.
 * const reader = new ByteReader(defLevelBytes);
 * const defLevels = decodeRleHybrid(
 *   reader,
 *   bitWidthForMax(descriptor.maxDefinitionLevel),
 *   pageHeader.numValues,
 * );
 * const nulls = defLevels.filter((l) => l < descriptor.maxDefinitionLevel).length;
 * ```
 */
export function decodeRleHybrid(r: ByteReader, bitWidth: number, count: number): number[] {
  const out = new Array<number>(count);
  if (bitWidth === 0) {
    out.fill(0);
    return out;
  }
  const valueBytes = Math.ceil(bitWidth / 8);
  let pos = 0;
  while (pos < count) {
    const header = r.readVarUint32();
    if ((header & 1) === 0) {
      const runLen = header >>> 1;
      const value = readIntLE(r, valueBytes);
      const end = pos + runLen < count ? pos + runLen : count;
      while (pos < end) out[pos++] = value;
    } else {
      const numGroups = header >>> 1;
      pos = unpackBits(r, bitWidth, numGroups, out, pos, count);
    }
  }
  return out;
}
function unpackBits(
  r: ByteReader,
  bitWidth: number,
  numGroups: number,
  out: number[],
  pos: number,
  count: number,
): number {
  if (bitWidth > 24) {
    const numValues = numGroups * 8;
    const bits = new BitReader(r);
    for (let g = 0; g < numValues; g++) {
      const value = bits.read(bitWidth);
      if (pos < count) out[pos++] = value;
    }
    return pos;
  }
  const packed = r.readBytes(numGroups * bitWidth);
  if (bitWidth === 1) {
    for (let i = 0; i < packed.byteLength && pos < count; i++) {
      const byte = packed[i]!;
      const rem = count - pos;
      if (rem >= 8) {
        out[pos] = byte & 1;
        out[pos + 1] = (byte >>> 1) & 1;
        out[pos + 2] = (byte >>> 2) & 1;
        out[pos + 3] = (byte >>> 3) & 1;
        out[pos + 4] = (byte >>> 4) & 1;
        out[pos + 5] = (byte >>> 5) & 1;
        out[pos + 6] = (byte >>> 6) & 1;
        out[pos + 7] = (byte >>> 7) & 1;
        pos += 8;
      } else {
        for (let b = 0; b < rem; b++) out[pos++] = (byte >>> b) & 1;
      }
    }
    return pos;
  }
  if (bitWidth === 2) {
    for (let i = 0; i < packed.byteLength && pos < count; i++) {
      const byte = packed[i]!;
      const rem = count - pos;
      if (rem >= 4) {
        out[pos] = byte & 3;
        out[pos + 1] = (byte >>> 2) & 3;
        out[pos + 2] = (byte >>> 4) & 3;
        out[pos + 3] = (byte >>> 6) & 3;
        pos += 4;
      } else {
        for (let b = 0; b < rem; b++) out[pos++] = (byte >>> (b * 2)) & 3;
      }
    }
    return pos;
  }
  if (bitWidth === 4) {
    for (let i = 0; i < packed.byteLength && pos < count; i++) {
      const byte = packed[i]!;
      out[pos++] = byte & 15;
      if (pos < count) out[pos++] = (byte >>> 4) & 15;
    }
    return pos;
  }
  if (bitWidth === 8) {
    const end = Math.min(packed.byteLength, count - pos);
    for (let i = 0; i < end; i++) out[pos++] = packed[i]!;
    return pos;
  }
  const mask = (1 << bitWidth) - 1;
  let acc = 0;
  let bits = 0;
  let bi = 0;
  const numValues = numGroups * 8;
  const take = Math.min(numValues, count - pos);
  for (let g = 0; g < take; g++) {
    while (bits < bitWidth) {
      acc |= packed[bi++]! << bits;
      bits += 8;
    }
    out[pos++] = acc & mask;
    acc >>>= bitWidth;
    bits -= bitWidth;
  }
  return pos;
}
/**
 * Encode definition levels for a flat column as an RLE-hybrid block prefixed
 * with its 4-byte little-endian byte length (the DATA_PAGE v1 layout).
 *
 * Returns an empty array when `maxLevel` is 0 — a required column stores no
 * definition levels, and the result is meant to be concatenated directly in
 * front of the encoded values, so "nothing" is the correct output rather than
 * a zero-length prefix. For a flat optional column `maxLevel` is 1 and each
 * level is 0 (null) or 1 (value present).
 *
 * DATA_PAGE v2 does not use this layout: v2 stores the raw un-prefixed run
 * stream (`encodeRleHybrid`) and records its byte length in the page header
 * instead.
 *
 * ```ts no_run
 * import { encodeDefinitionLevels } from 'internal:data/parquet/levels';
 *
 * // Rows: [3, null, 7] for an optional INT32 column.
 * const defBlock = encodeDefinitionLevels([1, 0, 1], 1);
 * // pageData = defBlock ++ plainEncode([3, 7])
 * ```
 */
export function encodeDefinitionLevels(levels: number[], maxLevel: number): Uint8Array {
  if (maxLevel === 0) return new Uint8Array(0);
  const body = encodeRleHybrid(levels, bitWidthForMax(maxLevel));
  const out = new Uint8Array(4 + body.byteLength);
  new DataView(out.buffer).setUint32(0, body.byteLength, true);
  out.set(body, 4);
  return out;
}
