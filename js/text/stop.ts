/**
 * fino:text/stop — incremental stop-sequence matching over streamed text.
 *
 * Streamed text often arrives in chunks that do not align with stop-sequence
 * boundaries: `"\nUs"` followed by `"er:"` can complete `"\nUser:"`. A
 * {@link StopMatcher} buffers only the shortest trailing suffix that could
 * still begin one of the configured stop sequences, emitting every earlier
 * character immediately so downstream consumers never see text that a later
 * chunk turns into a stop marker.
 *
 * Use this module for LLM token-stream truncation, line/sentinel framing over
 * incremental text, or any streaming text pipeline that must halt cleanly
 * without leaking partial delimiters. It performs exact substring matching
 * over UTF-16 strings; regular expressions and tokenization belong elsewhere.
 *
 * ## Design and lifecycle
 *
 * - Empty stop strings are ignored and duplicates are deduplicated at
 *   construction; non-string entries throw `TypeError`.
 * - With no non-empty stop sequences, every `push()` passes text straight
 *   through without buffering.
 * - When multiple stop sequences match within a single push, the match with
 *   the earliest start offset wins (ties keep constructor order). Text before
 *   that match is returned with `stopped: true` and `sequence` set; the stop
 *   sequence itself and any trailing text are discarded.
 * - Pushing again after `stopped` becomes `true` throws `Error`.
 * - Call `flush()` when the input stream ends without hitting a stop sequence
 *   to release any held partial-prefix tail.
 *
 * ## Example
 *
 * ```ts no_run
 * import { StopMatcher } from 'fino:text/stop';
 *
 * const matcher = new StopMatcher(['\nUser:', '###']);
 * let emitted = '';
 * for (const chunk of ['Hello!\nUs', 'er: next turn']) {
 *   const step = matcher.push(chunk);
 *   emitted += step.text;
 *   if (step.stopped) {
 *     console.log('stopped on', JSON.stringify(step.sequence));
 *     break;
 *   }
 * }
 * if (!matcher.stopped) emitted += matcher.flush();
 * console.log(emitted); // 'Hello!'
 * ```
 */

/** Outcome of one {@link StopMatcher.push} call. */
export interface StopResult {
  /** Prefix of text that is now confirmed not to belong to any stop sequence. */
  readonly text: string;
  /** Whether a stop sequence completed during this push; no further pushes are allowed. */
  readonly stopped: boolean;
  /** The stop sequence that matched when `stopped` is `true`; omitted otherwise. */
  readonly sequence?: string;
}

/**
 * Stateful incremental matcher that detects stop sequences across streamed
 * text chunks while buffering only the shortest possible partial prefix.
 */
export class StopMatcher {
  readonly #stops: readonly string[];
  #held = '';
  #stopped = false;

  /**
   * Create a matcher for `stops`. Empty strings are ignored and duplicates are
   * deduplicated; passing any non-string entry throws `TypeError`.
   */
  constructor(stops: readonly string[] = []) {
    for (const stop of stops) {
      if (typeof stop !== 'string') {
        throw new TypeError(`stop sequences must be strings; got ${typeof stop}`);
      }
    }
    this.#stops = [...new Set(stops.filter((stop) => stop.length > 0))];
  }

  /** Whether a stop sequence has already matched. */
  get stopped(): boolean {
    return this.#stopped;
  }

  /**
   * Feed the next `piece` of streamed text and return whatever prefix is safe
   * to emit. Throws `Error` if called after a stop sequence has already matched.
   */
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

  /** Release and clear any buffered partial-prefix tail at the end of a stream. */
  flush(): string {
    const held = this.#held;
    this.#held = '';
    return held;
  }

  /** Return the length of the longest suffix of `text` that is a proper prefix of a stop sequence. */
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
