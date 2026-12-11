/**
 * fino:bytes/checksum — CRC-32, CRC-32C, and FNV-1a over bytes.
 *
 * These are fast, non-cryptographic integrity checks and hashes for formats
 * and runtime bookkeeping: ZIP, gzip, and PNG use CRC-32; iSCSI, ext4,
 * Snappy framing, and many storage formats use CRC-32C; FNV-1a is a compact
 * hash for content keys, cache identities, and deterministic seeds. None of
 * them resists deliberate tampering — use `crypto.subtle` digests or HMAC
 * from `fino:security` when an adversary chooses the input.
 *
 * ## Design
 *
 * Every function is pure and accepts `BytesLike` input from `fino:bytes`, so
 * strings are hashed as their UTF-8 bytes. Each one also takes the previous
 * result as an optional second argument, which makes streaming a matter of
 * chaining: `crc32(tail, crc32(head))` equals `crc32(whole)`. CRC values are
 * unsigned 32-bit numbers in the conventional reflected, pre- and
 * post-inverted form, matching zlib's `crc32()` and the CRC-32C used by
 * `crc32c` implementations. Lookup tables are computed once per Realm on
 * first use and processed eight bytes at a time.
 *
 * FNV-1a is offered in 32-bit (`number`) and 64-bit (`bigint`) widths.
 * `fnv1a32Text` and `fnv1a64Text` are a widespread JavaScript variant that
 * folds UTF-16 code units instead of UTF-8 bytes; they agree with the byte
 * functions only for text whose code units are all below `0x80`, and they
 * exist so runtime seeds and identities computed that way stay stable.
 * `Fnv1a64` is an incremental accumulator for hashing structured input
 * without building one large buffer.
 *
 * ## Example
 *
 * ```ts no_run
 * import { crc32, crc32c, fnv1a64 } from 'fino:bytes/checksum';
 *
 * const body = new TextEncoder().encode('123456789');
 * crc32(body).toString(16); // 'cbf43926'
 * crc32c(body).toString(16); // 'e3069283'
 *
 * let running = 0;
 * for (const chunk of [body.subarray(0, 4), body.subarray(4)]) running = crc32(chunk, running);
 * console.assert(running === crc32(body));
 *
 * const key = fnv1a64('model:v1'); // bigint
 * ```
 */
import { type BytesLike, toBytes } from 'fino:bytes';

type Tables = Uint32Array[];

function buildTables(polynomial: number): Tables {
  const tables: Tables = [];
  const base = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ polynomial : c >>> 1;
    base[n] = c >>> 0;
  }
  tables.push(base);
  for (let t = 1; t < 8; t++) {
    const previous = tables[t - 1]!;
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) table[n] = (previous[n]! >>> 8) ^ base[previous[n]! & 0xff]!;
    tables.push(table);
  }
  return tables;
}

let crc32Tables: Tables | null = null;
let crc32cTables: Tables | null = null;

function updateCrc(tables: Tables, previous: number, bytes: Uint8Array): number {
  const [t0, t1, t2, t3, t4, t5, t6, t7] = tables as [
    Uint32Array,
    Uint32Array,
    Uint32Array,
    Uint32Array,
    Uint32Array,
    Uint32Array,
    Uint32Array,
    Uint32Array,
  ];
  let crc = ~previous;
  let i = 0;
  const length = bytes.length;
  const fast = length - (length % 8);
  while (i < fast) {
    const lo =
      crc ^ (bytes[i]! | (bytes[i + 1]! << 8) | (bytes[i + 2]! << 16) | (bytes[i + 3]! << 24));
    crc =
      t7[lo & 0xff]! ^
      t6[(lo >>> 8) & 0xff]! ^
      t5[(lo >>> 16) & 0xff]! ^
      t4[lo >>> 24]! ^
      t3[bytes[i + 4]!]! ^
      t2[bytes[i + 5]!]! ^
      t1[bytes[i + 6]!]! ^
      t0[bytes[i + 7]!]!;
    i += 8;
  }
  while (i < length) crc = (crc >>> 8) ^ t0[(crc ^ bytes[i++]!) & 0xff]!;
  return ~crc >>> 0;
}

function checkPrevious(previous: number, name: string): number {
  if (!Number.isInteger(previous) || previous < 0 || previous > 0xffffffff) {
    throw new RangeError(`${name} previous value must be an unsigned 32-bit integer`);
  }
  return previous;
}

/**
 * Compute the CRC-32 (IEEE 802.3, reflected polynomial `0xEDB88320`) of
 * `data`, as used by ZIP, gzip, PNG, and zlib's `crc32()`.
 *
 * Pass the result for earlier bytes as `previous` (default `0`) to continue
 * a running checksum. Returns an unsigned 32-bit integer. `previous` outside
 * the unsigned 32-bit range throws `RangeError`.
 */
export function crc32(data: BytesLike, previous = 0): number {
  crc32Tables ??= buildTables(0xedb88320);
  return updateCrc(crc32Tables, checkPrevious(previous, 'crc32'), toBytes(data));
}

/**
 * Compute the CRC-32C (Castagnoli, reflected polynomial `0x82F63B78`) of
 * `data`, as used by iSCSI, SCTP, ext4, Btrfs, and Snappy framing.
 *
 * Chains through `previous` exactly like `crc32`. Returns an unsigned 32-bit
 * integer.
 */
export function crc32c(data: BytesLike, previous = 0): number {
  crc32cTables ??= buildTables(0x82f63b78);
  return updateCrc(crc32cTables, checkPrevious(previous, 'crc32c'), toBytes(data));
}

/** The 32-bit FNV offset basis, `0x811C9DC5`: the FNV-1a 32 hash of no input. */
export const FNV1A32_OFFSET = 0x811c9dc5;

/** The 64-bit FNV offset basis, `0xCBF29CE484222325n`: the FNV-1a 64 hash of no input. */
export const FNV1A64_OFFSET = 0xcbf29ce484222325n;

/**
 * Compute the 32-bit FNV-1a hash of `data`'s bytes.
 *
 * `seed` (default `FNV1A32_OFFSET`) is the hash of any earlier input, so
 * `fnv1a32(b, fnv1a32(a))` hashes the concatenation of `a` and `b`. Returns
 * an unsigned 32-bit integer.
 */
export function fnv1a32(data: BytesLike, seed: number = FNV1A32_OFFSET): number {
  const bytes = toBytes(data);
  let hash = seed | 0;
  for (let i = 0; i < bytes.length; i++) hash = Math.imul(hash ^ bytes[i]!, 0x01000193);
  return hash >>> 0;
}

/**
 * Compute 32-bit FNV-1a over `text`'s UTF-16 code units rather than its
 * UTF-8 bytes.
 *
 * Each code unit is XORed in whole, which is the common JavaScript
 * formulation. It equals `fnv1a32(text)` only when every code unit is below
 * `0x80`. Prefer `fnv1a32` for new formats; use this variant to reproduce
 * hashes that were already defined this way.
 */
export function fnv1a32Text(text: string, seed: number = FNV1A32_OFFSET): number {
  let hash = seed | 0;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return hash >>> 0;
}

/**
 * Incremental 64-bit FNV-1a accumulator.
 *
 * The state is held as two 32-bit halves so folding never allocates a
 * `bigint` per byte. `update` folds bytes, `updateText` folds a string's
 * UTF-8 bytes followed by a `0xFF` separator — a byte UTF-8 never contains —
 * so successive strings cannot run together (`'ab','c'` hashes differently
 * from `'a','bc'`). Folding in pieces equals folding the concatenation.
 *
 * ```ts no_run
 * import { Fnv1a64 } from 'fino:bytes/checksum';
 *
 * const key = new Fnv1a64().updateText('matmul').updateText('f32[2,2]').value;
 * ```
 */
export class Fnv1a64 {
  #high: number;
  #low: number;

  /** Start from `seed`, which defaults to `FNV1A64_OFFSET`. */
  constructor(seed: bigint = FNV1A64_OFFSET) {
    const value = BigInt.asUintN(64, seed);
    this.#high = Number(value >> 32n);
    this.#low = Number(value & 0xffffffffn);
  }

  /** Fold `data`'s bytes (strings as UTF-8) and return this accumulator. */
  update(data: BytesLike): this {
    const bytes = toBytes(data);
    let high = this.#high;
    let low = this.#low;
    for (let i = 0; i < bytes.length; i++) {
      low = (low ^ bytes[i]!) >>> 0;
      // 0x100000001b3 = 2^40 + 0x1b3: multiply the low half by 0x1b3 with an
      // exact float product, then add the cross terms into the high half.
      const product = low * 0x1b3;
      high = (Math.imul(high, 0x1b3) + Math.floor(product / 0x100000000) + (low << 8)) >>> 0;
      low = product >>> 0;
    }
    this.#high = high;
    this.#low = low;
    return this;
  }

  /** Fold `text`'s UTF-8 bytes followed by a `0xFF` separator. */
  updateText(text: string): this {
    return this.update(text).update(SEPARATOR);
  }

  /** The unsigned 64-bit hash of everything folded so far. */
  get value(): bigint {
    return (BigInt(this.#high) << 32n) | BigInt(this.#low);
  }
}

const SEPARATOR = new Uint8Array([0xff]);

/**
 * Compute the 64-bit FNV-1a hash of `data`'s bytes as an unsigned `bigint`.
 *
 * `seed` (default `FNV1A64_OFFSET`) chains earlier input like `fnv1a32`.
 */
export function fnv1a64(data: BytesLike, seed: bigint = FNV1A64_OFFSET): bigint {
  return new Fnv1a64(seed).update(data).value;
}

/**
 * Compute 64-bit FNV-1a over `text`'s UTF-16 code units, the 64-bit
 * counterpart of `fnv1a32Text`.
 */
export function fnv1a64Text(text: string, seed: bigint = FNV1A64_OFFSET): bigint {
  const value = BigInt.asUintN(64, seed);
  let high = Number(value >> 32n);
  let low = Number(value & 0xffffffffn);
  for (let i = 0; i < text.length; i++) {
    low = (low ^ text.charCodeAt(i)) >>> 0;
    const product = low * 0x1b3;
    high = (Math.imul(high, 0x1b3) + Math.floor(product / 0x100000000) + (low << 8)) >>> 0;
    low = product >>> 0;
  }
  return (BigInt(high) << 32n) | BigInt(low);
}
