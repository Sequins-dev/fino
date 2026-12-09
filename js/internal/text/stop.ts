/**
 * internal:text/stop - stop sequences over streamed text.
 *
 * Generated text arrives in pieces that do not respect stop-sequence
 * boundaries: `"\nUs"` then `"er:"` can complete `"\nUser:"`. A
 * {@link StopMatcher} holds back the shortest tail that could still begin a
 * stop sequence, so a stream never shows text that a later piece turns into
 * a stop, and it reports the text before the earliest match once one
 * completes. The stop sequence itself is never emitted.
 *
 * @internal
 */

/** What one {@link StopMatcher.push} released. */
export interface StopResult {
  /** Text that is now safe to emit. */
  readonly text: string;
  /** Whether a stop sequence completed; nothing more should be pushed. */
  readonly stopped: boolean;
  /** The stop sequence that matched, when `stopped`. */
  readonly sequence?: string;
}

/** Matches stop sequences across pushed text pieces. */
export class StopMatcher {
  readonly #stops: readonly string[];
  #held = '';
  #stopped = false;

  /** Empty strings are ignored; with no sequences every piece passes straight through. */
  constructor(stops: readonly string[] = []) {
    for (const stop of stops) {
      if (typeof stop !== 'string')
        throw new TypeError(`stop sequences must be strings; got ${typeof stop}`);
    }
    this.#stops = [...new Set(stops.filter((stop) => stop.length > 0))];
  }

  /** Whether a stop sequence has matched. */
  get stopped(): boolean {
    return this.#stopped;
  }

  /** Feed the next piece of text. */
  push(piece: string): StopResult {
    if (this.#stopped) throw new Error('StopMatcher: a stop sequence already matched');
    const text = this.#held + piece;
    let at = -1;
    let sequence: string | undefined;
    for (const stop of this.#stops) {
      const found = text.indexOf(stop);
      if (found !== -1 && (at === -1 || found < at)) {
        at = found;
        sequence = stop;
      }
    }
    if (sequence !== undefined) {
      this.#stopped = true;
      this.#held = '';
      return { text: text.slice(0, at), stopped: true, sequence };
    }
    const hold = this.#partial(text);
    this.#held = text.slice(text.length - hold);
    return { text: text.slice(0, text.length - hold), stopped: false };
  }

  /** Release any held text at the end of generation. */
  flush(): string {
    const held = this.#held;
    this.#held = '';
    return held;
  }

  /** The length of the longest suffix of `text` that is a proper prefix of a stop sequence. */
  #partial(text: string): number {
    let longest = 0;
    for (const stop of this.#stops) {
      const max = Math.min(stop.length - 1, text.length);
      for (let n = max; n > longest; n--) {
        if (text.endsWith(stop.slice(0, n))) {
          longest = n;
          break;
        }
      }
    }
    return longest;
  }
}
