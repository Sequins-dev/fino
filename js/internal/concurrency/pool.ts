/**
 * internal:concurrency/pool — generic bounded async resource pool with FIFO
 * waiters, health-check eviction, and idempotent shutdown.
 *
 * Resources are allocated lazily up to `max` via `create()` and kept for reuse
 * after `release()`. When all slots are checked out, `acquire()` queues callers
 * in FIFO order. Unhealthy resources (according to `isHealthy`) are destroyed
 * and evicted on both checkout and release, freeing their slot for waiting or
 * future callers.
 *
 * @internal
 */

/** Configuration for a {@link ResourcePool}. */
export interface ResourcePoolOptions<T> {
  /** Maximum number of concurrently allocated resources (default `10`). */
  max?: number;
  /** Allocate a new resource for the pool. */
  create: () => Promise<T>;
  /** Dispose of an evicted or closed resource. */
  destroy: (resource: T) => void | Promise<void>;
  /**
   * Optional liveness check invoked when picking an idle resource or returning
   * one via `release()`. Returning `false` evicts and destroys the resource.
   */
  isHealthy?: (resource: T) => boolean;
  /** Error message used when acquiring from or draining a closed pool. */
  closedMessage?: string;
}

interface PoolWaiter<T> {
  resolve(resource: T): void;
  reject(err: Error): void;
}

/**
 * Bounded async resource pool with lazy allocation, FIFO wait queue, health
 * checking, and scoped `use()` execution.
 */
export class ResourcePool<T> {
  readonly #max: number;
  readonly #create: () => Promise<T>;
  readonly #destroy: (resource: T) => void | Promise<void>;
  readonly #isHealthy: ((resource: T) => boolean) | undefined;
  readonly #closedMessage: string;
  readonly #idle: T[] = [];
  readonly #waiters: PoolWaiter<T>[] = [];
  #total = 0;
  #closed = false;
  #closing: Promise<void> | null = null;

  constructor(options: ResourcePoolOptions<T>) {
    const max = options.max ?? 10;
    if (!Number.isInteger(max) || max < 1) {
      throw new RangeError(`ResourcePool max must be a positive integer, got ${max}`);
    }
    this.#max = max;
    this.#create = options.create;
    this.#destroy = options.destroy;
    this.#isHealthy = options.isHealthy;
    this.#closedMessage = options.closedMessage ?? 'resource pool is closed';
  }

  /** Maximum number of resources this pool may allocate simultaneously. */
  get max(): number {
    return this.#max;
  }

  /** Total resources currently allocated (idle + checked out + creating). */
  get size(): number {
    return this.#total;
  }

  /** Number of idle resources parked in the pool. */
  get idleCount(): number {
    return this.#idle.length;
  }

  /** Number of `acquire()` callers currently queued waiting for a resource. */
  get waitingCount(): number {
    return this.#waiters.length;
  }

  /** Whether {@link close} has been called. */
  get closed(): boolean {
    return this.#closed;
  }

  /**
   * Check a resource out of the pool.
   *
   * Reuses a healthy idle resource when available, allocates a new one while
   * under `max`, and otherwise waits in FIFO order until a resource or slot
   * becomes available. Rejects if the pool is closed.
   */
  async acquire(): Promise<T> {
    if (this.#closed) throw new Error(this.#closedMessage);
    while (this.#idle.length > 0) {
      const idle = this.#idle.pop()!;
      if (this.#checkHealthy(idle)) return idle;
      this.#total = Math.max(0, this.#total - 1);
      this.#destroyQuietly(idle);
    }
    if (this.#total >= this.#max) {
      return new Promise<T>((resolve, reject) => {
        this.#waiters.push({ resolve, reject });
      });
    }
    return this.#open();
  }

  /**
   * Return a checked-out resource to the pool.
   *
   * If the pool is closed, the resource is destroyed. If `isHealthy` returns
   * `false`, the resource is destroyed, its slot is freed, and the next FIFO
   * waiter (if any) receives a freshly allocated resource. Otherwise the
   * resource is handed directly to the next FIFO waiter or parked idle.
   */
  release(resource: T): void {
    if (this.#closed) {
      this.#destroyQuietly(resource);
      return;
    }
    if (!this.#checkHealthy(resource)) {
      this.#total = Math.max(0, this.#total - 1);
      this.#destroyQuietly(resource);
      this.#pumpWaiter();
      return;
    }
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter.resolve(resource);
      return;
    }
    this.#idle.push(resource);
  }

  /**
   * Acquire a resource, invoke `fn` with it, and release it when `fn` settles.
   */
  async use<R>(fn: (resource: T) => Promise<R>): Promise<R> {
    const resource = await this.acquire();
    try {
      return await fn(resource);
    } finally {
      this.release(resource);
    }
  }

  /**
   * Close the pool: destroy every idle resource and reject all queued waiters.
   * Checked-out resources are destroyed when released. Repeated and concurrent
   * calls share the first close.
   */
  close(): Promise<void> {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  /** Alias for {@link close}, supporting `await using`. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  #checkHealthy(resource: T): boolean {
    if (!this.#isHealthy) return true;
    try {
      return Boolean(this.#isHealthy(resource));
    } catch {
      return false;
    }
  }

  async #open(): Promise<T> {
    this.#total++;
    try {
      const resource = await this.#create();
      if (this.#closed) {
        this.#destroyQuietly(resource);
        throw new Error(this.#closedMessage);
      }
      return resource;
    } catch (err) {
      this.#total = Math.max(0, this.#total - 1);
      this.#pumpWaiter();
      throw err;
    }
  }

  #pumpWaiter(): void {
    if (this.#closed || this.#total >= this.#max) return;
    const waiter = this.#waiters.shift();
    if (waiter) {
      this.#open().then(waiter.resolve, waiter.reject);
    }
  }

  #destroyQuietly(resource: T): void {
    try {
      const result = this.#destroy(resource);
      if (
        result !== null &&
        typeof result === 'object' &&
        typeof (result as PromiseLike<unknown>).then === 'function'
      ) {
        Promise.resolve(result).catch(() => {});
      }
    } catch {}
  }

  async #close(): Promise<void> {
    this.#closed = true;
    const idle = this.#idle.splice(0);
    const waiters = this.#waiters.splice(0);
    for (const waiter of waiters) {
      waiter.reject(new Error(this.#closedMessage));
    }
    try {
      await Promise.all(idle.map((resource) => this.#destroy(resource)));
    } finally {
      this.#total = 0;
    }
  }
}
