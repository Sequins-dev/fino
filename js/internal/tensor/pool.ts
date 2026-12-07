/**
 * internal:tensor/pool — a stream-ordered pool of device buffers.
 *
 * Allocation is on the dispatch path, so a device allocator call per
 * operation is not affordable. Requests round up to a power-of-two bucket and
 * released buffers are kept for reuse. Reuse on the stream a buffer was
 * released on needs no synchronisation, because the release is ordered after
 * its last use there. Reuse on another stream records an event on the old
 * stream and makes the new one wait for it, so a new writer can never overtake
 * an old reader.
 *
 * The counters are part of the contract: tests use them to show that a view
 * allocates nothing and that a training step returns the pool to baseline.
 *
 * @internal
 */
import type { DeviceBackend, DeviceBuffer, Stream } from 'internal:tensor/backend';

/** The smallest bucket; smaller requests gain nothing from a tighter fit. */
export const MIN_BUCKET = 256;

/**
 * Requests above this are allocated at their exact size and returned to the
 * device on release, as rounding multi-megabyte buffers to a power of two
 * wastes more memory than an allocator call costs.
 */
export const LARGE_THRESHOLD = 64 * 1024 * 1024;

/** The pool's counters. */
export interface PoolStats {
  /** Bytes allocated from the device and not yet returned, in use or free. */
  readonly held: number;
  /** Bytes currently handed out. */
  readonly inUse: number;
  /** Buffers currently handed out. */
  readonly live: number;
  /** Requests served from a free buffer. */
  readonly hits: number;
  /** Requests that needed a device allocation. */
  readonly misses: number;
  /** Buffers reclaimed by a finalizer instead of an explicit release. */
  readonly leaked: number;
}

/** A buffer handed out by a pool. Each take returns a new lease. */
export interface Lease {
  readonly buffer: DeviceBuffer;
  /** The bucket size, at least {@link requested}. */
  readonly bytes: number;
  /** The size asked for. */
  readonly requested: number;
  /** The stream the lease was taken on. */
  readonly stream: Stream;
}

/** The bucket a request of `bytes` falls in. */
export function bucketFor(bytes: number): number {
  if (bytes > LARGE_THRESHOLD) return bytes;
  let size = MIN_BUCKET;
  while (size < bytes) size *= 2;
  return size;
}

interface Slot {
  buffer: DeviceBuffer;
  bytes: number;
  /** The stream the buffer was last released on. */
  stream: Stream;
}

/** The buffer pool of one backend. */
export class BufferPool {
  #backend: DeviceBackend;
  #free = new Map<number, Slot[]>();
  #live = new WeakMap<Lease, Slot>();
  #held = 0;
  #inUse = 0;
  #liveCount = 0;
  #hits = 0;
  #misses = 0;
  #leaked = 0;

  constructor(backend: DeviceBackend) {
    this.#backend = backend;
  }

  /** A buffer of at least `bytes`, usable by work ordered on `stream`. */
  take(bytes: number, stream: Stream): Lease {
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new RangeError(`invalid buffer size ${bytes}`);
    }
    const size = bucketFor(Math.max(bytes, 1));
    let slot = this.#reuse(size, stream);
    if (slot) {
      this.#hits++;
    } else {
      this.#misses++;
      slot = { buffer: this.#backend.alloc(size, stream), bytes: size, stream };
      this.#held += size;
    }
    this.#inUse += size;
    this.#liveCount++;
    const lease: Lease = Object.freeze({
      buffer: slot.buffer,
      bytes: size,
      requested: bytes,
      stream,
    });
    this.#live.set(lease, slot);
    return lease;
  }

  /**
   * Release `lease` once the work ordered on `stream` is done with it; by
   * default the stream it was taken on. Releasing a lease twice throws, since
   * the second release would hand the buffer to two owners.
   */
  give(lease: Lease, stream: Stream = lease.stream): void {
    const slot = this.#live.get(lease);
    if (!slot) throw new Error('this buffer was already released, or is not from this pool');
    this.#live.delete(lease);
    this.#inUse -= slot.bytes;
    this.#liveCount--;
    slot.stream = stream;
    if (slot.bytes > LARGE_THRESHOLD) {
      this.#backend.free(slot.buffer, stream);
      this.#held -= slot.bytes;
      return;
    }
    let list = this.#free.get(slot.bytes);
    if (!list) {
      list = [];
      this.#free.set(slot.bytes, list);
    }
    list.push(slot);
  }

  /** Count a buffer a finalizer reclaimed because its owner never released it. */
  noteLeak(): void {
    this.#leaked++;
  }

  /** Return every free buffer to the device. Buffers in use are unaffected. */
  trim(): void {
    for (const list of this.#free.values()) {
      for (const slot of list) {
        this.#backend.free(slot.buffer, slot.stream);
        this.#held -= slot.bytes;
      }
    }
    this.#free.clear();
  }

  /** A snapshot of the counters. */
  stats(): PoolStats {
    return {
      held: this.#held,
      inUse: this.#inUse,
      live: this.#liveCount,
      hits: this.#hits,
      misses: this.#misses,
      leaked: this.#leaked,
    };
  }

  /**
   * A free buffer of `size`, preferring the most recently released one on
   * `stream`, which needs no ordering. One from another stream is ordered
   * after the work its release followed.
   */
  #reuse(size: number, stream: Stream): Slot | undefined {
    const list = this.#free.get(size);
    if (!list || list.length === 0) return undefined;
    let at = list.length - 1;
    while (at >= 0 && list[at]!.stream.id !== stream.id) at--;
    if (at >= 0) return list.splice(at, 1)[0];
    const slot = list.pop()!;
    const event = this.#backend.createEvent();
    this.#backend.record(event, slot.stream);
    this.#backend.wait(stream, event);
    slot.stream = stream;
    return slot;
  }
}

const pools = new WeakMap<DeviceBackend, BufferPool>();

/** The pool serving `backend` in this Realm, created on first use. */
export function poolFor(backend: DeviceBackend): BufferPool {
  let pool = pools.get(backend);
  if (!pool) {
    pool = new BufferPool(backend);
    pools.set(backend, pool);
  }
  return pool;
}
