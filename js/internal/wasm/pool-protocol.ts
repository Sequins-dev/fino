/**
 * internal:wasm/pool-protocol - the control block a Wasm pool shares with its workers.
 *
 * Int32 words, then up to {@link ARG_COUNT} f64 arguments at byte {@link ARGS}.
 * The caller writes a job's words and arguments, resets `DONE`, stores the
 * new generation in the high bits of `CLAIM` (chunk index 0) and in
 * `GENERATION`, and notifies `GENERATION`. Anyone may then claim chunk `i`
 * by a compare-and-swap of `CLAIM` from `gen << 20 | i` to `gen << 20 | i + 1`,
 * run it, and add one to `DONE`.
 *
 * @internal
 */

/** The current job's generation, waited on by idle workers. */
export const GENERATION = 0;
/** `generation << 20 | next chunk`. */
export const CLAIM = 1;
/** Chunks finished. */
export const DONE = 2;
/** Chunks in the job. */
export const TOTAL = 3;
/** The function's id: its position among every module's exports, in order. */
export const FN = 4;
/** The argument indices that take a chunk's start and end. */
export const LO = 5;
export const HI = 6;
/** The span of each chunk. */
export const STEP = 7;
/** Set once the pool is closed. */
export const STOP = 8;
/** The end of the range. */
export const UNITS = 9;
/** Int32 words before the arguments. */
const WORDS = 16;
/** Byte offset of the arguments. */
export const ARGS = WORDS * 4;
/** The most arguments a function may take. */
export const ARG_COUNT = 16;
/** The size of the control block. */
export const CONTROL_BYTES = ARGS + ARG_COUNT * 8;

/** The worker entry: serve jobs until idle for `idleMs` or the pool stops. */
export type PoolWorker = (
  memory: WebAssembly.Memory,
  modules: Uint8Array[],
  control: SharedArrayBuffer,
  idleMs: number,
) => number;
