/**
 * internal:collections/ring-queue — power-of-two circular FIFO queue.
 *
 * Provides $O(1)$ amortized `push()`, `unshift()`, `shift()`, `peek()`,
 * `at()`, `clear()`, and `drain()` without the $O(N)$ element shifting of
 * `Array.prototype.shift()`. References are cleared to `undefined` on shift
 * and oversized backing arrays shrink with hysteresis so transient bursts do
 * not pin memory or keep dequeued objects alive for GC.
 *
 * @internal
 */

const MIN_CAPACITY = 8;
const SHRINK_THRESHOLD_CAPACITY = 16;

/**
 * Generic power-of-two ring buffer queue.
 *
 * Backing storage is allocated lazily on the first insertion, so idle queues
 * carry zero array allocation overhead.
 *
 * @internal
 */
export class RingQueue<T> {
  #items: Array<T | undefined> = [];
  #head = 0;
  #tail = 0;
  #length = 0;
  #mask = 0;

  /** Number of items currently queued. */
  get length(): number {
    return this.#length;
  }

  /** Whether the queue contains no items. */
  get isEmpty(): boolean {
    return this.#length === 0;
  }

  #ensureSpace(): void {
    const cap = this.#items.length;
    if (cap === 0) {
      this.#items = new Array<T | undefined>(MIN_CAPACITY);
      this.#mask = MIN_CAPACITY - 1;
      return;
    }
    if (this.#length < cap) return;
    this.#resize(cap << 1);
  }

  #resize(newCap: number): void {
    const next = new Array<T | undefined>(newCap);
    const items = this.#items;
    const cap = items.length;
    const len = this.#length;
    const head = this.#head;
    if (len > 0) {
      const firstPart = Math.min(len, cap - head);
      for (let i = 0; i < firstPart; i++) {
        next[i] = items[head + i];
      }
      for (let i = firstPart; i < len; i++) {
        next[i] = items[i - firstPart];
      }
    }
    this.#items = next;
    this.#head = 0;
    this.#tail = len;
    this.#mask = newCap - 1;
  }

  #maybeShrink(): void {
    const cap = this.#items.length;
    if (cap <= SHRINK_THRESHOLD_CAPACITY) {
      if (this.#length === 0) {
        this.#head = 0;
        this.#tail = 0;
      }
      return;
    }
    if (this.#length <= cap >>> 2) {
      const nextCap = Math.max(SHRINK_THRESHOLD_CAPACITY, cap >>> 1);
      this.#resize(nextCap);
    }
  }

  /** Append `value` to the back of the queue. */
  push(value: T): void {
    this.#ensureSpace();
    this.#items[this.#tail] = value;
    this.#tail = (this.#tail + 1) & this.#mask;
    this.#length++;
  }

  /** Prepend `value` to the front of the queue. */
  unshift(value: T): void {
    this.#ensureSpace();
    this.#head = (this.#head - 1) & this.#mask;
    this.#items[this.#head] = value;
    this.#length++;
  }

  /** Remove and return the front item, or `undefined` when empty. */
  shift(): T | undefined {
    if (this.#length === 0) return undefined;
    const head = this.#head;
    const value = this.#items[head];
    this.#items[head] = undefined;
    this.#head = (head + 1) & this.#mask;
    this.#length--;
    this.#maybeShrink();
    return value;
  }

  /** Return the front item without removing it, or `undefined` when empty. */
  peek(): T | undefined {
    return this.#length === 0 ? undefined : this.#items[this.#head];
  }

  /** Return the item at logical `index` (`0 <= index < length`), or `undefined`. */
  at(index: number): T | undefined {
    if (index < 0 || index >= this.#length) return undefined;
    return this.#items[(this.#head + index) & this.#mask];
  }

  /** Replace the item at logical `index` (`0 <= index < length`). */
  setAt(index: number, value: T): void {
    if (index < 0 || index >= this.#length) {
      throw new RangeError(`RingQueue index ${index} out of bounds (length ${this.#length})`);
    }
    this.#items[(this.#head + index) & this.#mask] = value;
  }

  /**
   * Remove the first occurrence of `value` (by `===`), preserving FIFO order
   * for remaining items. Returns `true` if found and removed.
   */
  remove(value: T): boolean {
    const len = this.#length;
    if (len === 0) return false;
    const items = this.#items;
    const mask = this.#mask;
    const head = this.#head;
    let found = -1;
    for (let i = 0; i < len; i++) {
      if (items[(head + i) & mask] === value) {
        found = i;
        break;
      }
    }
    if (found === -1) return false;
    if (found === 0) {
      this.shift();
      return true;
    }
    for (let i = found; i < len - 1; i++) {
      items[(head + i) & mask] = items[(head + i + 1) & mask];
    }
    const last = (head + len - 1) & mask;
    items[last] = undefined;
    this.#tail = last;
    this.#length--;
    this.#maybeShrink();
    return true;
  }

  /** Remove and return all queued items in FIFO order. */
  drain(): T[] {
    const len = this.#length;
    if (len === 0) return [];
    const out = new Array<T>(len);
    const items = this.#items;
    const mask = this.#mask;
    const head = this.#head;
    for (let i = 0; i < len; i++) {
      const slot = (head + i) & mask;
      out[i] = items[slot]!;
      items[slot] = undefined;
    }
    this.#head = 0;
    this.#tail = 0;
    this.#length = 0;
    if (items.length > SHRINK_THRESHOLD_CAPACITY) {
      this.#items = new Array<T | undefined>(SHRINK_THRESHOLD_CAPACITY);
      this.#mask = SHRINK_THRESHOLD_CAPACITY - 1;
    }
    return out;
  }

  /** Discard all queued items and clear slot references. */
  clear(): void {
    const len = this.#length;
    if (len === 0) return;
    const items = this.#items;
    const mask = this.#mask;
    const head = this.#head;
    for (let i = 0; i < len; i++) {
      items[(head + i) & mask] = undefined;
    }
    this.#head = 0;
    this.#tail = 0;
    this.#length = 0;
    if (items.length > SHRINK_THRESHOLD_CAPACITY) {
      this.#items = new Array<T | undefined>(SHRINK_THRESHOLD_CAPACITY);
      this.#mask = SHRINK_THRESHOLD_CAPACITY - 1;
    }
  }

  /** Iterate queued items in FIFO order without mutating the queue. */
  *[Symbol.iterator](): IterableIterator<T> {
    const len = this.#length;
    const items = this.#items;
    const mask = this.#mask;
    const head = this.#head;
    for (let i = 0; i < len; i++) {
      yield items[(head + i) & mask]!;
    }
  }
}
