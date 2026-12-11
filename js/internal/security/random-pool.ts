/**
 * internal:security/random-pool — Realm-local buffered CSPRNG pool.
 *
 * Amortizes `RAND_bytes` FFI calls for small cryptographic random requests
 * (such as `randomInt`, WebSocket 4-byte masking keys, and short nonces) by
 * refilling a 4 KiB Realm-local scratch buffer and zeroing each consumed slice
 * immediately on read. When a deterministic Realm `randomOverride()` is
 * installed, the pool is bypassed so seeded executions draw directly and
 * deterministically from the override.
 *
 * @internal
 */
import { randBytes } from 'internal:openssl/crypto';
import { randomOverride } from 'internal:runtime/random';

const DEFAULT_POOL_SIZE = 4096;
const DEFAULT_MAX_POOLED_REQUEST = 64;

/**
 * Buffered CSPRNG pool backed by an injectable fill callback.
 *
 * Each `fill()` or `readUint32()` zeroes the consumed portion of the internal
 * buffer immediately so spent random bytes do not linger in heap memory.
 *
 * @internal
 */
export class CsprngPool {
  #buf: ArrayBuffer;
  #u8: Uint8Array;
  #view: DataView;
  #offset: number;
  #size: number;
  #maxPooled: number;
  #fillFn: (buf: ArrayBuffer, len: number) => void;

  constructor(
    size: number = DEFAULT_POOL_SIZE,
    maxPooled: number = DEFAULT_MAX_POOLED_REQUEST,
    fillFn: (buf: ArrayBuffer, len: number) => void = randBytes,
  ) {
    this.#size = size;
    this.#maxPooled = Math.min(maxPooled, size);
    this.#buf = new ArrayBuffer(size);
    this.#u8 = new Uint8Array(this.#buf);
    this.#view = new DataView(this.#buf);
    this.#offset = size;
    this.#fillFn = fillFn;
  }

  /** Number of unconsumed bytes currently available without refilling. */
  get available(): number {
    return this.#size - this.#offset;
  }

  #refill(): void {
    this.#fillFn(this.#buf, this.#size);
    this.#offset = 0;
  }

  /**
   * Fill `target` with cryptographically random bytes.
   *
   * Requests larger than `maxPooled` bypass the pool and allocate directly via
   * the underlying fill callback.
   */
  fill(target: Uint8Array): void {
    const len = target.byteLength;
    if (len === 0) return;
    if (len > this.#maxPooled) {
      if (
        target.byteOffset === 0 &&
        target.buffer.byteLength === len &&
        target.buffer instanceof ArrayBuffer
      ) {
        this.#fillFn(target.buffer, len);
      } else {
        const tmp = new ArrayBuffer(len);
        this.#fillFn(tmp, len);
        target.set(new Uint8Array(tmp));
      }
      return;
    }
    if (this.#size - this.#offset < len) {
      this.#refill();
    }
    const start = this.#offset;
    const end = start + len;
    target.set(this.#u8.subarray(start, end));
    this.#u8.fill(0, start, end);
    this.#offset = end;
  }

  /** Return an unsigned 32-bit random integer (big-endian bytes from the pool). */
  nextUint32(): number {
    if (this.#size - this.#offset < 4) {
      this.#refill();
    }
    const start = this.#offset;
    const value = this.#view.getUint32(start, false);
    this.#u8[start] = 0;
    this.#u8[start + 1] = 0;
    this.#u8[start + 2] = 0;
    this.#u8[start + 3] = 0;
    this.#offset = start + 4;
    return value;
  }

  /** Zero and discard any buffered bytes (e.g. for explicit hygiene or tests). */
  clear(): void {
    this.#u8.fill(0);
    this.#offset = this.#size;
  }
}

let _defaultPool: CsprngPool | null = null;

function getDefaultPool(): CsprngPool {
  if (_defaultPool === null) {
    _defaultPool = new CsprngPool();
  }
  return _defaultPool;
}

/**
 * Fill `target` with random bytes using the Realm-local `CsprngPool` when
 * platform entropy is active, or directly from `randomOverride()` when a
 * deterministic simulation source is installed.
 *
 * @internal
 */
export function fillPooledRandomBytes(target: Uint8Array): void {
  const len = target.byteLength;
  if (len === 0) return;
  const source = randomOverride();
  if (source !== null) {
    source.fillBytes(target);
    return;
  }
  getDefaultPool().fill(target);
}

/**
 * Return `length` random bytes using the Realm-local `CsprngPool` for small
 * requests (`<= 64` bytes) and direct `randBytes()` for larger ones.
 *
 * @internal
 */
export function pooledRandomBytes(length: number): Uint8Array {
  if (length === 0) return new Uint8Array(0);
  const out = new Uint8Array(length);
  fillPooledRandomBytes(out);
  return out;
}

/**
 * Return a random unsigned 32-bit integer from the Realm-local `CsprngPool`,
 * preserving exact byte-order compatibility with `randBytes` + big-endian
 * `DataView.getUint32(0, false)` under deterministic `randomOverride()`.
 *
 * @internal
 */
export function pooledRandomUint32(): number {
  const source = randomOverride();
  if (source !== null) {
    const tmp = new Uint8Array(4);
    source.fillBytes(tmp);
    return ((tmp[0]! << 24) | (tmp[1]! << 16) | (tmp[2]! << 8) | tmp[3]!) >>> 0;
  }
  return getDefaultPool().nextUint32();
}
