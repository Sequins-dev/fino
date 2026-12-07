/**
 * internal:hash/fnv64 — 64-bit FNV-1a.
 *
 * A fast, non-cryptographic content hash for structural keys: equal input
 * bytes always fold to equal values, in every Realm and on every platform.
 * Never use it where an adversary chooses the input.
 *
 * @internal
 */

const encoder = new TextEncoder();

// 0xff never occurs in UTF-8.
const SEPARATOR = new Uint8Array([0xff]);

/**
 * 64-bit FNV-1a, folded byte by byte. The state is two 32-bit halves so a
 * step costs a few float multiplies rather than bigint arithmetic; the prime
 * is 2^40 + 0x1b3, so the high half takes the low half shifted by 8.
 */
export class Fnv64 {
  #high = 0xcbf29ce4;
  #low = 0x84222325;

  /** Fold `bytes` in. */
  bytes(bytes: Uint8Array): this {
    let high = this.#high;
    let low = this.#low;
    for (const byte of bytes) {
      low = (low ^ byte) >>> 0;
      const product = low * 0x1b3;
      high = (Math.imul(high, 0x1b3) + Math.floor(product / 0x100000000) + (low << 8)) >>> 0;
      low = product >>> 0;
    }
    this.#high = high;
    this.#low = low;
    return this;
  }

  /** Fold `text`'s UTF-8 bytes in, followed by a separator no text contains. */
  text(text: string): this {
    return this.bytes(encoder.encode(text)).bytes(SEPARATOR);
  }

  /** Fold a 64-bit word in, little-endian. */
  word(value: bigint): this {
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setBigUint64(0, BigInt.asUintN(64, value), true);
    return this.bytes(bytes);
  }

  /** The hash of everything folded so far. */
  get value(): bigint {
    return (BigInt(this.#high) << 32n) | BigInt(this.#low);
  }
}
