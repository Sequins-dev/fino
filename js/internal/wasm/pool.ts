/**
 * internal:wasm/pool - run a Wasm function over a range on several threads.
 *
 * A pool instantiates the same modules over one shared `WebAssembly.Memory`
 * in the calling Realm and in worker Realms on the reactor pool. `run` splits
 * a range into chunks that the caller and the workers claim from a shared
 * control block, and returns once every chunk is done. Every chunk runs the
 * same code whichever thread claims it, so results do not depend on how
 * many workers there are, or on whether any are running at all: the caller
 * claims whatever the workers do not, so a pool whose workers have not
 * started, have gone idle, or cannot be created still finishes the work.
 *
 * A worker waits for jobs with a timeout and returns to its event loop once
 * it has been idle that long, so it never holds a reactor thread for longer
 * than the work keeps it busy; the next `run` wakes it again.
 *
 * @internal
 */
import { Realm } from 'fino:realm';
import { mintEntryToken } from 'internal:realm-native';
import {
  ARGS,
  CLAIM,
  CONTROL_BYTES,
  DONE,
  FN,
  GENERATION,
  HI,
  LO,
  STEP,
  STOP,
  TOTAL,
  UNITS,
  ARG_COUNT,
  type PoolWorker,
} from 'internal:wasm/pool-protocol';

/** Options for {@link WasmPool}. */
export interface WasmPoolOptions {
  /** The shared memory every module imports as `env.memory`. */
  readonly memory: WebAssembly.Memory;
  /** Module binaries importing only `env.memory`. */
  readonly modules: readonly Uint8Array[];
  /** Worker Realms besides the caller; 0 runs everything on the caller. */
  readonly workers: number;
  /** How long an idle worker waits for the next job before returning. Defaults to 50ms. */
  readonly idleMs?: number;
  /** How long `run` waits for a claimed chunk to finish before giving up. Defaults to 30s. */
  readonly stallMs?: number;
}

/** Where a job's range goes among a function's arguments. */
export interface PoolRange {
  /** The index of the argument that takes the start of a chunk. */
  readonly lo: number;
  /** The index of the argument that takes its end. */
  readonly hi: number;
  /** The range is [0, count). */
  readonly count: number;
  /** Chunks start at multiples of this. Defaults to 1. */
  readonly step?: number;
}

type WasmFunction = (...args: number[]) => void;

/** The exported functions of `modules` over `memory`, in module then export order. */
export function instantiateAll(
  memory: WebAssembly.Memory,
  modules: readonly Uint8Array[],
): Map<string, WasmFunction>[] {
  return modules.map((bytes) => {
    const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes as BufferSource), {
      env: { memory },
    });
    const functions = new Map<string, WasmFunction>();
    for (const [name, value] of Object.entries(instance.exports)) {
      if (typeof value === 'function') functions.set(name, value as WasmFunction);
    }
    return functions;
  });
}

/** A set of Wasm modules that run ranges of work on the caller and worker Realms. */
export class WasmPool {
  readonly workers: number;
  readonly #memory: WebAssembly.Memory;
  readonly #modules: readonly Uint8Array[];
  readonly #functions: Map<string, WasmFunction>[];
  readonly #ids = new Map<string, number>();
  readonly #byId: WasmFunction[] = [];
  readonly #control = new SharedArrayBuffer(CONTROL_BYTES);
  readonly #words = new Int32Array(this.#control, 0, ARGS / 4);
  readonly #args = new Float64Array(this.#control, ARGS, ARG_COUNT);
  readonly #idleMs: number;
  readonly #stallMs: number;
  readonly #realms: (Realm<PoolWorker> | null)[];
  readonly #serving: boolean[];
  #generation = 0;
  #closed = false;
  #chunks = 0;
  #callerChunks = 0;

  constructor(options: WasmPoolOptions) {
    const { memory, modules, workers } = options;
    if (!Number.isSafeInteger(workers) || workers < 0) {
      throw new RangeError(`a pool needs a non-negative whole number of workers, not ${workers}`);
    }
    this.workers = workers;
    this.#memory = memory;
    this.#modules = modules.map((bytes) => Uint8Array.from(bytes));
    this.#functions = instantiateAll(memory, this.#modules);
    this.#functions.forEach((functions, module) => {
      for (const [name, fn] of functions) {
        this.#ids.set(`${module}:${name}`, this.#byId.length);
        this.#byId.push(fn);
      }
    });
    this.#idleMs = options.idleMs ?? 50;
    this.#stallMs = options.stallMs ?? 30_000;
    this.#realms = new Array(workers).fill(null);
    this.#serving = new Array(workers).fill(false);
  }

  /** The id of export `name` of module `module`, for {@link run}. */
  id(module: number, name: string): number {
    const id = this.#ids.get(`${module}:${name}`);
    if (id === undefined) throw new RangeError(`module ${module} exports no function '${name}'`);
    return id;
  }

  /**
   * Call function `id` with `args` over chunks of `range`, setting the
   * arguments at `range.lo` and `range.hi` to each chunk's bounds, and return
   * once every chunk has run.
   */
  run(id: number, args: readonly number[], range: PoolRange): void {
    if (this.#closed) throw new Error('the Wasm pool was closed');
    const fn = this.#byId[id];
    if (!fn) throw new RangeError(`no pool function ${id}`);
    if (args.length > ARG_COUNT)
      throw new RangeError(`a pool job takes at most ${ARG_COUNT} arguments`);
    const step = range.step ?? 1;
    const units = Math.ceil(range.count / step);
    if (units === 0) return;
    const threads = this.workers + 1;
    const chunks = this.workers === 0 ? 1 : Math.min(units, threads * 4);
    const per = Math.ceil(units / chunks) * step;
    const total = Math.ceil(range.count / per);
    if (total === 1 || this.workers === 0) {
      const call = [...args];
      call[range.lo] = 0;
      call[range.hi] = range.count;
      fn(...call);
      return;
    }
    this.#arm();
    const words = this.#words;
    this.#args.set(args);
    words[FN] = id;
    words[LO] = range.lo;
    words[HI] = range.hi;
    words[STEP] = per;
    words[TOTAL] = total;
    words[UNITS] = range.count;
    Atomics.store(words, DONE, 0);
    // The generation in the claim word's high bits keeps a worker that read an
    // older job from claiming a chunk of this one.
    this.#generation = (this.#generation + 1) & 0x7ff;
    Atomics.store(words, CLAIM, this.#generation << 20);
    Atomics.store(words, GENERATION, this.#generation);
    Atomics.notify(words, GENERATION);
    this.#chunks += total;
    const call = [...args];
    for (;;) {
      const word = Atomics.load(words, CLAIM);
      const index = word & 0xfffff;
      if (index >= total) break;
      if (Atomics.compareExchange(words, CLAIM, word, word + 1) !== word) continue;
      call[range.lo] = index * per;
      call[range.hi] = Math.min(range.count, (index + 1) * per);
      fn(...call);
      this.#callerChunks++;
      Atomics.add(words, DONE, 1);
    }
    let spins = 0;
    let deadline = 0;
    while (Atomics.load(words, DONE) < total) {
      if (++spins % 4096 !== 0) continue;
      const now = performance.now();
      if (deadline === 0) deadline = now + this.#stallMs;
      else if (now > deadline) {
        this.close();
        throw new Error(`a Wasm pool worker did not finish its chunk within ${this.#stallMs}ms`);
      }
    }
  }

  // Start (or restart) every worker that is not waiting for jobs.
  #arm(): void {
    for (let i = 0; i < this.workers; i++) {
      if (this.#serving[i]) continue;
      let realm = this.#realms[i];
      if (!realm) {
        try {
          realm = new Realm<PoolWorker>({
            entry: 'internal:wasm/pool-worker',
            entryToken: mintEntryToken('wasm-pool-worker'),
          });
        } catch {
          // A Realm that may not spawn workers runs everything on the caller.
          this.#realms[i] = null;
          continue;
        }
        this.#realms[i] = realm;
      }
      this.#serving[i] = true;
      realm.call(this.#memory, this.#modules as Uint8Array[], this.#control, this.#idleMs).then(
        () => (this.#serving[i] = false),
        () => {
          this.#serving[i] = false;
          this.#realms[i]?.terminate({ force: true });
          this.#realms[i] = null;
        },
      );
    }
  }

  /** Chunks split across threads so far, and how many of them the caller ran itself. */
  get stats(): { readonly chunks: number; readonly callerChunks: number } {
    return { chunks: this.#chunks, callerChunks: this.#callerChunks };
  }

  /** Stop the workers. Further calls to {@link run} throw. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    Atomics.store(this.#words, STOP, 1);
    Atomics.notify(this.#words, GENERATION);
    for (const realm of this.#realms) realm?.terminate();
    this.#realms.fill(null);
  }

  [Symbol.dispose](): void {
    this.close();
  }
}
