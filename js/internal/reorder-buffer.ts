/**
 * internal:reorder-buffer — restore sequence order for out-of-order deliveries.
 *
 * Transports that fan one logical stream across several paths (multiple QUIC
 * streams, relays, retries) can deliver numbered frames out of order. A
 * `ReorderBuffer` accepts each frame with its sequence number and releases the
 * longest newly contiguous run, so the consumer always sees frames in sequence
 * order exactly once.
 *
 * The buffer owns ordering only. Framing, which stream a sequence belongs to,
 * and what to do with released values stay with the caller; keep one buffer
 * per independently numbered stream. Stale sequences (already released) and
 * duplicates of a buffered sequence are ignored. The buffer retains every
 * early frame until its gap fills, so callers that face untrusted peers must
 * bound `pending` themselves or discard the buffer with the stream.
 *
 * ```ts no_run
 * import { ReorderBuffer } from 'internal:reorder-buffer';
 *
 * const frames = new ReorderBuffer<string>(1);
 * frames.accept(2, 'b'); // []
 * frames.accept(1, 'a'); // ['a', 'b']
 * frames.accept(1, 'a'); // [] (stale)
 * console.log(frames.next); // 3
 * ```
 *
 * @internal
 */

/** In-order release of integer-sequenced values received in any order. @internal */
export class ReorderBuffer<T> {
  #next: number;
  readonly #pending = new Map<number, T>();
  /**
   * Create a buffer expecting `first` as its first sequence number.
   *
   * `first` defaults to `0` and must be a safe integer.
   */
  constructor(first = 0) {
    if (!Number.isSafeInteger(first)) throw new RangeError('first must be a safe integer');
    this.#next = first;
  }
  /** The next sequence number the buffer will release. */
  get next(): number {
    return this.#next;
  }
  /** The most recently released sequence number (`next - 1`). */
  get released(): number {
    return this.#next - 1;
  }
  /** Number of early values held while waiting for a gap to fill. */
  get pending(): number {
    return this.#pending.size;
  }
  /**
   * Accept one value and return every value that is now contiguous.
   *
   * Returns the run starting at `next`, in order, and advances `next` past it.
   * Returns an empty array when `sequence` is ahead of a gap (the value is
   * held), stale, or a duplicate of a held sequence (the first copy wins).
   * Throws `RangeError` for a non-integer sequence.
   */
  accept(sequence: number, value: T): T[] {
    if (!Number.isSafeInteger(sequence)) throw new RangeError('sequence must be a safe integer');
    if (sequence < this.#next || this.#pending.has(sequence)) return [];
    if (sequence !== this.#next) {
      this.#pending.set(sequence, value);
      return [];
    }
    const ready = [value];
    this.#next++;
    while (this.#pending.size > 0) {
      const held = this.#pending.get(this.#next);
      if (held === undefined && !this.#pending.has(this.#next)) break;
      this.#pending.delete(this.#next++);
      ready.push(held as T);
    }
    return ready;
  }
}
