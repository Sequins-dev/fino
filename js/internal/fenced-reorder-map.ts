/**
 * internal:fenced-reorder-map — keyed sequence reordering with terminal fencing.
 *
 * Composes `ReorderBuffer` across many independent logical streams keyed by `K`,
 * adding a terminal fence (`fence(key, lastSeq, value)`) that waits until every
 * message up to and including `lastSeq` has been released in order before
 * firing. Any message arriving with `seq > lastSeq` (while fenced or after the
 * fence fires) is dropped rather than buffered or delivered.
 *
 * Used by both `internal:cluster/seed` and `internal:cluster/client` to order
 * `PORT_MSG` frames arriving on independent WebTransport streams and fence
 * `REALM_EXIT` behind the realm's declared final port sequence.
 *
 * ```ts no_run
 * import { FencedReorderMap } from 'internal:fenced-reorder-map';
 *
 * const map = new FencedReorderMap<string, string, { done: true }>(1);
 * map.accept('p1', 2, 'second');              // { ready: [], fence: undefined }
 * map.fence('p1', 2, { done: true });         // undefined (waiting for seq 1)
 * map.accept('p1', 1, 'first');               // { ready: ['first', 'second'], fence: { done: true } }
 * map.accept('p1', 3, 'late-after-exit');     // { ready: [], fence: undefined }
 * ```
 *
 * @internal
 */
import { ReorderBuffer } from './reorder-buffer.ts';

/** Result returned by `FencedReorderMap.accept()`. @internal */
export interface FencedAcceptResult<T, F> {
  /** Contiguous values released in sequence order (up to any fence `lastSeq`). */
  ready: T[];
  /** Terminal fence value if this acceptance satisfied a held fence. */
  fence: F | undefined;
}

interface PendingFence<F> {
  lastSeq: number;
  value: F;
}

/**
 * Keyed map of `ReorderBuffer<T>` instances with per-key terminal fencing.
 *
 * @internal
 */
export class FencedReorderMap<K, T, F> {
  readonly #first: number;
  readonly #buffers = new Map<K, ReorderBuffer<T>>();
  readonly #pendingFences = new Map<K, PendingFence<F>>();
  readonly #fenced = new Set<K>();

  /**
   * Create a map whose per-key `ReorderBuffer`s start at sequence `first`
   * (default `1`, matching 1-based cluster `PORT_MSG` sequences).
   */
  constructor(first = 1) {
    if (!Number.isSafeInteger(first)) throw new RangeError('first must be a safe integer');
    this.#first = first;
  }

  /** Last released sequence number for `key`, or `first - 1` when unseen. */
  released(key: K): number {
    return this.#buffers.get(key)?.released ?? this.#first - 1;
  }

  /** Whether `key`'s terminal fence has already fired (and has not been cleared). */
  isFenced(key: K): boolean {
    return this.#fenced.has(key);
  }

  /** Number of active reorder buffers currently tracked. */
  get activeBuffers(): number {
    return this.#buffers.size;
  }

  /** Number of held fences still waiting on missing messages. */
  get pendingFences(): number {
    return this.#pendingFences.size;
  }

  /**
   * Accept one sequenced value for `key`.
   *
   * Drops values for keys that have already fenced, and drops values whose
   * `sequence` exceeds a pending fence's `lastSeq`. If accepting `sequence`
   * advances `released(key)` to or past a pending fence's `lastSeq`, the fence
   * fires in the same return value, the key's buffer is released, and the key
   * is marked fenced so any later arrivals are dropped.
   */
  accept(key: K, sequence: number, value: T): FencedAcceptResult<T, F> {
    if (!Number.isSafeInteger(sequence)) throw new RangeError('sequence must be a safe integer');
    if (this.#fenced.has(key)) return { ready: [], fence: undefined };

    const pendingFence = this.#pendingFences.get(key);
    if (pendingFence !== undefined && sequence > pendingFence.lastSeq) {
      return { ready: [], fence: undefined };
    }

    let buffer = this.#buffers.get(key);
    if (buffer === undefined) {
      buffer = new ReorderBuffer<T>(this.#first);
      this.#buffers.set(key, buffer);
    }

    const startNext = buffer.next;
    let ready = buffer.accept(sequence, value);
    if (pendingFence !== undefined && ready.length > 0) {
      // If a frame with seq > lastSeq had arrived before fence() was called,
      // cap the released slice at lastSeq so post-fence frames never leak out.
      const maxAllowed = Math.max(0, pendingFence.lastSeq - startNext + 1);
      if (ready.length > maxAllowed) ready = ready.slice(0, maxAllowed);
    }

    if (pendingFence !== undefined && buffer.released >= pendingFence.lastSeq) {
      this.#pendingFences.delete(key);
      this.#buffers.delete(key);
      this.#fenced.add(key);
      return { ready, fence: pendingFence.value };
    }

    return { ready, fence: undefined };
  }

  /**
   * Register a terminal fence for `key` at `lastSeq`.
   *
   * Returns `value` immediately if `released(key) >= lastSeq` (marking `key`
   * fenced and releasing its buffer), or stores the fence and returns
   * `undefined` until preceding messages arrive. Returns `undefined` if `key`
   * has already fired a fence.
   */
  fence(key: K, lastSeq: number, value: F): F | undefined {
    if (!Number.isSafeInteger(lastSeq)) throw new RangeError('lastSeq must be a safe integer');
    if (this.#fenced.has(key)) return undefined;
    if (this.released(key) >= lastSeq) {
      this.#pendingFences.delete(key);
      this.#buffers.delete(key);
      this.#fenced.add(key);
      return value;
    }
    this.#pendingFences.set(key, { lastSeq, value });
    return undefined;
  }

  /** Forget all ordering, pending-fence, and fenced state for `key`. */
  delete(key: K): void {
    this.#buffers.delete(key);
    this.#pendingFences.delete(key);
    this.#fenced.delete(key);
  }

  /** Forget all state for every key matching `predicate`. */
  deleteWhere(predicate: (key: K) => boolean): void {
    for (const key of [...this.#buffers.keys()]) {
      if (predicate(key)) this.#buffers.delete(key);
    }
    for (const key of [...this.#pendingFences.keys()]) {
      if (predicate(key)) this.#pendingFences.delete(key);
    }
    for (const key of [...this.#fenced.values()]) {
      if (predicate(key)) this.#fenced.delete(key);
    }
  }

  /** Clear all buffers, pending fences, and fenced markers. */
  clear(): void {
    this.#buffers.clear();
    this.#pendingFences.clear();
    this.#fenced.clear();
  }
}
