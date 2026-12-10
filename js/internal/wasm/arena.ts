/**
 * internal:wasm/arena - a heap inside one shared `WebAssembly.Memory`.
 *
 * Wasm kernels read and write only their own linear memory, so data they
 * work on in place must live there. A {@link WasmArena} hands out aligned,
 * zero-filled ranges of a shared memory and takes them back, growing the
 * memory when no free range fits. The memory is shared so that growing it
 * never detaches a view handed out earlier, and so worker Realms can map the
 * same memory.
 *
 * Free ranges are kept sorted by offset and merged with their neighbours;
 * an allocation takes the first range that fits. Allocations are few and
 * large (tensors and scratch space), so this simple policy is enough.
 *
 * @internal
 */

const PAGE = 65536;

/** Options for {@link WasmArena}. */
export interface WasmArenaOptions {
  /** Pages to start with. Default 16 (1 MiB). */
  initialPages?: number;
  /** Most pages the memory may grow to. Default 65536 (4 GiB). */
  maximumPages?: number;
  /** Bytes at the start of the memory that are never handed out. Default 0. */
  reserved?: number;
}

/** Aligned ranges of a shared Wasm memory. */
export class WasmArena {
  readonly memory: WebAssembly.Memory;
  readonly maximumPages: number;
  // Sorted, non-adjacent free ranges as [offset, bytes] pairs.
  readonly #free: [number, number][] = [];
  readonly #sizes = new Map<number, number>();
  #used = 0;

  constructor(options: WasmArenaOptions = {}) {
    const initial = options.initialPages ?? 16;
    this.maximumPages = options.maximumPages ?? 65536;
    const reserved = align(options.reserved ?? 0, 16);
    if (!Number.isSafeInteger(initial) || initial <= 0 || initial > this.maximumPages) {
      throw new RangeError(`initialPages must be in 1..${this.maximumPages}; got ${initial}`);
    }
    if (reserved >= initial * PAGE)
      throw new RangeError(`reserved ${reserved} bytes do not fit ${initial} pages`);
    this.memory = new WebAssembly.Memory({ initial, maximum: this.maximumPages, shared: true });
    this.#free.push([reserved, initial * PAGE - reserved]);
  }

  /** Bytes currently allocated, including alignment padding. */
  get used(): number {
    return this.#used;
  }

  /** The memory's current size in bytes. */
  get capacity(): number {
    return this.memory.buffer.byteLength;
  }

  /**
   * The offset of `bytes` zero-filled bytes aligned to `alignment` (a power
   * of two of at least 16). A zero-byte request still gets a distinct range.
   */
  allocate(bytes: number, alignment = 16): number {
    if (!Number.isSafeInteger(bytes) || bytes < 0)
      throw new RangeError(`invalid allocation size ${bytes}`);
    if (!Number.isSafeInteger(alignment) || alignment < 16 || (alignment & (alignment - 1)) !== 0) {
      throw new RangeError(`alignment must be a power of two of at least 16; got ${alignment}`);
    }
    const size = align(Math.max(bytes, 1), 16);
    let at = this.#fit(size, alignment);
    if (at < 0) {
      this.#grow(size + alignment);
      at = this.#fit(size, alignment);
      if (at < 0) throw new RangeError(`the arena cannot fit ${bytes} bytes`);
    }
    this.#sizes.set(at, size);
    this.#used += size;
    new Uint8Array(this.memory.buffer, at, size).fill(0);
    return at;
  }

  /** Return a range from {@link allocate}. */
  free(offset: number): void {
    const size = this.#sizes.get(offset);
    if (size === undefined) throw new Error(`no allocation starts at ${offset}`);
    this.#sizes.delete(offset);
    this.#used -= size;
    this.#release(offset, size);
  }

  /** A view of `bytes` bytes at `offset`, valid for the life of the arena. */
  view(offset: number, bytes: number): Uint8Array<ArrayBuffer> {
    // A shared memory's buffer never detaches, so the view stays valid as it grows.
    return new Uint8Array(this.memory.buffer as unknown as ArrayBuffer, offset, bytes);
  }

  #fit(size: number, alignment: number): number {
    for (let i = 0; i < this.#free.length; i++) {
      const [start, length] = this.#free[i]!;
      const at = align(start, alignment);
      const end = start + length;
      if (at + size > end) continue;
      const pieces: [number, number][] = [];
      if (at > start) pieces.push([start, at - start]);
      if (at + size < end) pieces.push([at + size, end - at - size]);
      this.#free.splice(i, 1, ...pieces);
      return at;
    }
    return -1;
  }

  #release(offset: number, size: number): void {
    let i = 0;
    while (i < this.#free.length && this.#free[i]![0] < offset) i++;
    this.#free.splice(i, 0, [offset, size]);
    // Merge with the following range, then with the preceding one.
    const next = this.#free[i + 1];
    if (next && offset + size === next[0]) {
      this.#free[i]![1] += next[1];
      this.#free.splice(i + 1, 1);
    }
    const previous = this.#free[i - 1];
    if (previous && previous[0] + previous[1] === offset) {
      previous[1] += this.#free[i]![1];
      this.#free.splice(i, 1);
    }
  }

  #grow(atLeast: number): void {
    const pages = this.memory.buffer.byteLength / PAGE;
    // Double, but by at least what is needed and at most the maximum.
    const wanted = Math.min(
      this.maximumPages,
      Math.max(pages * 2, pages + Math.ceil(atLeast / PAGE)),
    );
    if (wanted <= pages)
      throw new RangeError(`the arena is at its maximum of ${this.maximumPages} pages`);
    const old = pages * PAGE;
    this.memory.grow(wanted - pages);
    this.#release(old, (wanted - pages) * PAGE);
  }
}

function align(value: number, alignment: number): number {
  return Math.ceil(value / alignment) * alignment;
}
