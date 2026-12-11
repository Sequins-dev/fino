/**
 * internal:collections/min-heap — generic indexed binary min-heap.
 *
 * Provides $O(\log n)$ `push`, `pop`, `delete`, and `update`, plus $O(1)$
 * `peek`, `size`, `has`, `setReferenced`, `isReferenced`, and `referencedCount`.
 *
 * When callers pass intrusive index hooks (`getIndex` / `setIndex`), heap
 * operations avoid maintaining a secondary `Map`, keeping sift swaps
 * allocation-free on hot event-loop paths. Without hooks, the heap maintains
 * an internal `Map<T, number>` so any item type works out of the box.
 *
 * @internal
 */

/** Optional intrusive index hooks avoiding a side-table `Map`. @internal */
export interface MinHeapIndexHooks<T> {
  /** Read the current heap index stored on `item`, or `-1` when absent. */
  getIndex(item: T): number;
  /** Record `item`'s current heap index, or `-1` upon removal. */
  setIndex(item: T, index: number): void;
}

/**
 * Generic binary min-heap supporting indexed deletion and $O(1)$ referenced-item
 * counting.
 *
 * @internal
 */
export class MinHeap<T> {
  readonly #compare: (a: T, b: T) => number;
  readonly #hooks: MinHeapIndexHooks<T> | null;
  readonly #indexMap: Map<T, number> | null;
  readonly #items: T[] = [];
  readonly #referenced: boolean[] = [];
  #referencedCount = 0;

  constructor(compare: (a: T, b: T) => number, hooks?: MinHeapIndexHooks<T>) {
    this.#compare = compare;
    this.#hooks = hooks ?? null;
    this.#indexMap = hooks === undefined ? new Map<T, number>() : null;
  }

  /** Total number of items currently in the heap. */
  get size(): number {
    return this.#items.length;
  }

  /** Number of items currently marked as referenced ($O(1)$). */
  get referencedCount(): number {
    return this.#referencedCount;
  }

  /** Return the minimum item without removing it, or `undefined` if empty. */
  peek(): T | undefined {
    return this.#items[0];
  }

  /** Return whether `item` is currently stored in this heap ($O(1)$). */
  has(item: T): boolean {
    const idx = this.#indexOf(item);
    return idx >= 0 && idx < this.#items.length && this.#items[idx] === item;
  }

  /** Insert `item` with the given initial `referenced` state ($O(\log n)$). */
  push(item: T, referenced: boolean = true): void {
    const idx = this.#items.length;
    this.#items.push(item);
    this.#referenced.push(referenced);
    if (referenced) this.#referencedCount++;
    this.#setIndex(item, idx);
    this.#siftUp(idx);
  }

  /** Remove and return the minimum item, or `undefined` if empty ($O(\log n)$). */
  pop(): T | undefined {
    if (this.#items.length === 0) return undefined;
    return this.#removeAt(0);
  }

  /** Remove `item` from the heap in $O(\log n)$. Returns `true` if removed. */
  delete(item: T): boolean {
    const idx = this.#indexOf(item);
    if (idx < 0 || idx >= this.#items.length || this.#items[idx] !== item) {
      return false;
    }
    this.#removeAt(idx);
    return true;
  }

  /** Re-establish heap order after mutating `item`'s priority in place ($O(\log n)$). */
  update(item: T): boolean {
    const idx = this.#indexOf(item);
    if (idx < 0 || idx >= this.#items.length || this.#items[idx] !== item) {
      return false;
    }
    if (idx > 0 && this.#compare(item, this.#items[(idx - 1) >>> 1]!) < 0) {
      this.#siftUp(idx);
    } else {
      this.#siftDown(idx);
    }
    return true;
  }

  /** Update whether `item` contributes to `referencedCount` ($O(1)$). */
  setReferenced(item: T, referenced: boolean): boolean {
    const idx = this.#indexOf(item);
    if (idx < 0 || idx >= this.#items.length || this.#items[idx] !== item) {
      return false;
    }
    const prev = this.#referenced[idx]!;
    if (prev !== referenced) {
      this.#referenced[idx] = referenced;
      this.#referencedCount += referenced ? 1 : -1;
    }
    return true;
  }

  /** Report whether `item` is in the heap and currently marked referenced ($O(1)$). */
  isReferenced(item: T): boolean {
    const idx = this.#indexOf(item);
    return (
      idx >= 0 &&
      idx < this.#items.length &&
      this.#items[idx] === item &&
      this.#referenced[idx] === true
    );
  }

  /** Remove all items and reset `referencedCount` to zero. */
  clear(): void {
    if (this.#hooks !== null) {
      for (let i = 0; i < this.#items.length; i++) {
        this.#hooks.setIndex(this.#items[i]!, -1);
      }
    } else {
      this.#indexMap!.clear();
    }
    this.#items.length = 0;
    this.#referenced.length = 0;
    this.#referencedCount = 0;
  }

  #indexOf(item: T): number {
    if (this.#hooks !== null) return this.#hooks.getIndex(item);
    return this.#indexMap!.get(item) ?? -1;
  }

  #setIndex(item: T, index: number): void {
    if (this.#hooks !== null) {
      this.#hooks.setIndex(item, index);
    } else if (index < 0) {
      this.#indexMap!.delete(item);
    } else {
      this.#indexMap!.set(item, index);
    }
  }

  #removeAt(idx: number): T {
    const items = this.#items;
    const refs = this.#referenced;
    const removed = items[idx]!;
    if (refs[idx]) this.#referencedCount--;

    const lastIdx = items.length - 1;
    if (this.#hooks !== null) {
      this.#hooks.setIndex(removed, -1);
    } else if (this.#indexMap!.get(removed) === idx) {
      this.#indexMap!.delete(removed);
    }

    if (idx === lastIdx) {
      items.pop();
      refs.pop();
      return removed;
    }

    const moved = items.pop()!;
    const movedRef = refs.pop()!;
    items[idx] = moved;
    refs[idx] = movedRef;
    this.#setIndex(moved, idx);

    if (idx > 0 && this.#compare(moved, items[(idx - 1) >>> 1]!) < 0) {
      this.#siftUp(idx);
    } else {
      this.#siftDown(idx);
    }
    return removed;
  }

  #siftUp(idx: number): void {
    const items = this.#items;
    const refs = this.#referenced;
    const compare = this.#compare;
    const item = items[idx]!;
    const itemRef = refs[idx]!;
    while (idx > 0) {
      const parentIdx = (idx - 1) >>> 1;
      const parent = items[parentIdx]!;
      if (compare(item, parent) >= 0) break;
      items[idx] = parent;
      refs[idx] = refs[parentIdx]!;
      this.#setIndex(parent, idx);
      idx = parentIdx;
    }
    items[idx] = item;
    refs[idx] = itemRef;
    this.#setIndex(item, idx);
  }

  #siftDown(idx: number): void {
    const items = this.#items;
    const refs = this.#referenced;
    const compare = this.#compare;
    const len = items.length;
    const item = items[idx]!;
    const itemRef = refs[idx]!;
    const half = len >>> 1;
    while (idx < half) {
      let childIdx = (idx << 1) + 1;
      let child = items[childIdx]!;
      const rightIdx = childIdx + 1;
      if (rightIdx < len && compare(items[rightIdx]!, child) < 0) {
        childIdx = rightIdx;
        child = items[rightIdx]!;
      }
      if (compare(item, child) <= 0) break;
      items[idx] = child;
      refs[idx] = refs[childIdx]!;
      this.#setIndex(child, idx);
      idx = childIdx;
    }
    items[idx] = item;
    refs[idx] = itemRef;
    this.#setIndex(item, idx);
  }
}
