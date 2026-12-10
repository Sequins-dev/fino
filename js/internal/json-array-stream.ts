/**
 * internal:json-array-stream — write one JSON array incrementally.
 *
 * A reporter that streams results still owes its reader a single valid JSON
 * document. `JsonArrayStream` writes `[` before the first element, a `,`
 * separator before every later element (never after one, so there is no
 * trailing comma to clean up on an early exit), and `]` on `close()`. Each
 * element is one line. Closing is idempotent and ignores later elements, so
 * every exit path -- normal, failing, bail-out, fatal -- can close the array
 * with its final element without checking whether another path already did.
 *
 * ```ts no_run
 * import { JsonArrayStream } from 'internal:json-array-stream';
 *
 * const stream = new JsonArrayStream((line) => console.log(line));
 * stream.write({ type: 'item', n: 1 });
 * stream.close({ type: 'summary', ok: true }); // [ / {...} / ,{...} / ]
 * ```
 *
 * @internal
 */

/** Writes one line of the array's text. */
export type JsonLineWriter = (line: string) => void;

/**
 * Converts values JSON has no encoding for: a `bigint` becomes its decimal
 * string, so streaming an element never throws partway through the array.
 */
function replacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}

/** An append-only JSON array written one element per line. @internal */
export class JsonArrayStream {
  #write: JsonLineWriter;
  #elements = 0;
  #closed = false;

  constructor(write: JsonLineWriter) {
    this.#write = write;
  }

  /** Whether `close()` has written the closing bracket. */
  get closed(): boolean {
    return this.#closed;
  }

  /** Number of elements written so far. */
  get length(): number {
    return this.#elements;
  }

  /** Send later lines somewhere else, such as a restored stdout. */
  redirect(write: JsonLineWriter): void {
    this.#write = write;
  }

  /** Append one element; ignored once the array is closed. */
  write(value: unknown): void {
    if (this.#closed) return;
    const text = JSON.stringify(value, replacer) ?? 'null';
    if (this.#elements === 0) this.#write('[');
    this.#write(this.#elements === 0 ? text : `,${text}`);
    this.#elements++;
  }

  /**
   * Append `last`, when given, and close the array. An empty array is still
   * written, so the output is valid JSON. Later calls do nothing.
   */
  close(last?: unknown): void {
    if (this.#closed) return;
    if (last !== undefined) this.write(last);
    if (this.#elements === 0) this.#write('[');
    this.#write(']');
    this.#closed = true;
  }
}
