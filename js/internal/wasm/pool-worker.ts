/**
 * internal:wasm/pool-worker - the entry of a Wasm pool's worker Realms.
 *
 * Instantiates the pool's modules over its shared memory and claims chunks
 * of each job (see internal:wasm/pool-protocol) until no job arrives for
 * `idleMs` or the pool stops, then returns how many chunks it ran.
 *
 * @internal
 */
import { instantiateAll } from 'internal:wasm/pool';
import {
  ARG_COUNT,
  ARGS,
  CLAIM,
  DONE,
  FN,
  GENERATION,
  HI,
  LO,
  STEP,
  STOP,
  TOTAL,
  UNITS,
  type PoolWorker,
} from 'internal:wasm/pool-protocol';

const instances = new WeakMap<WebAssembly.Memory, ((...args: number[]) => void)[]>();

// Poll GENERATION for up to SPIN_MS; true once it moves from `generation`.
const SPIN_MS = 2;
function spin(words: Int32Array, generation: number): boolean {
  const until = performance.now() + SPIN_MS;
  for (let i = 1; ; i++) {
    if (Atomics.load(words, GENERATION) !== generation) return true;
    if (i % 256 === 0 && performance.now() > until) return false;
  }
}

const serve: PoolWorker = (memory, modules, control, idleMs) => {
  let functions = instances.get(memory);
  if (!functions) {
    functions = instantiateAll(memory, modules).flatMap((exports) => [...exports.values()]);
    instances.set(memory, functions);
  }
  const words = new Int32Array(control, 0, ARGS / 4);
  const args = new Float64Array(control, ARGS, ARG_COUNT);
  let ran = 0;
  let seen = -1;
  for (;;) {
    if (Atomics.load(words, STOP) !== 0) return ran;
    const generation = Atomics.load(words, GENERATION);
    if (generation === seen) {
      // Jobs of a model's forward pass come tens of microseconds apart, closer
      // than a futex wake-up, so poll briefly before sleeping.
      if (spin(words, generation)) continue;
      if (Atomics.wait(words, GENERATION, generation, idleMs) === 'timed-out') return ran;
      continue;
    }
    seen = generation;
    // Everything below was written before GENERATION, so it belongs to this job
    // until a claim under this generation fails.
    const fn = functions[words[FN]!]!;
    const total = words[TOTAL]!;
    const per = words[STEP]!;
    const count = words[UNITS]!;
    const lo = words[LO]!;
    const hi = words[HI]!;
    const call = Array.from(args);
    for (;;) {
      const word = Atomics.load(words, CLAIM);
      if (word >>> 20 !== generation) break;
      const index = word & 0xfffff;
      if (index >= total) break;
      if (Atomics.compareExchange(words, CLAIM, word, word + 1) !== word) continue;
      call[lo] = index * per;
      call[hi] = Math.min(count, (index + 1) * per);
      fn(...call);
      ran++;
      Atomics.add(words, DONE, 1);
    }
  }
};

export default serve;
