/**
 * internal:tty/input — shared UTF-8, CSI, key, and SGR mouse input decoding for terminal apps.
 *
 * Centralizes raw terminal byte decoding and incremental stream reassembly for
 * fullscreen TUI (`fino:tty/tui`), inline TUI (`fino:tty/inline`), and the
 * interactive REPL (`fino:commands/repl`).
 *
 * `decodeTuiInput()` decodes one complete buffer synchronously.
 * `TerminalInputDecoder` holds streaming UTF-8 and incomplete escape-sequence
 * state across chunk boundaries. `TuiInput` wraps an async byte source (stdin
 * by default) with an escape hold window so split CSI sequences reassemble
 * while a standalone Escape key still delivers promptly.
 *
 * @internal
 */
import { writeStdout } from '../../tty.ts';
import { stdin } from '../../process.ts';
import type { ReadResult } from '../stream.ts';
import { timeout as loopTimeout } from '../runtime/loop.ts';
import { enterMouseMode, enterRawMode, exitMouseMode } from './bindings.ts';
import type { UiKeyEvent, UiMouseEvent } from 'fino:ui/components';

/** Keyboard event decoded from terminal input. */
export type TuiKeyEvent = UiKeyEvent;
/** Mouse event decoded from SGR terminal mouse reporting. */
export type TuiMouseEvent = UiMouseEvent;
/** Terminal input event consumed by TUI applications and the REPL. */
export type TuiEvent = TuiKeyEvent | TuiMouseEvent;

const oneShotDecoder = new TextDecoder();
const DEFAULT_ESCAPE_TIMEOUT_MS = 25;

function keyEvent(key: string, extra: Partial<TuiKeyEvent> = {}): TuiKeyEvent {
  return {
    type: 'key',
    key,
    ...extra,
  };
}

/** Decode a complete CSI sequence into a key or SGR mouse event, or `null` if unknown. */
export function decodeCsi(sequence: string): TuiEvent | null {
  if (sequence === '\x1B[A') return keyEvent('up');
  if (sequence === '\x1B[B') return keyEvent('down');
  if (sequence === '\x1B[C') return keyEvent('right');
  if (sequence === '\x1B[D') return keyEvent('left');
  if (sequence === '\x1B[H') return keyEvent('home');
  if (sequence === '\x1B[F') return keyEvent('end');
  if (sequence === '\x1B[Z') return keyEvent('tab', { shift: true });
  const sgr = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(sequence);
  if (sgr) {
    const code = Number(sgr[1]);
    const x = Math.max(0, Number(sgr[2]) - 1);
    const y = Math.max(0, Number(sgr[3]) - 1);
    const releaseMarker = sgr[4] === 'm';
    const base = code & 3;
    const shift = (code & 4) !== 0;
    const alt = (code & 8) !== 0;
    const ctrl = (code & 16) !== 0;
    const drag = (code & 32) !== 0;
    const wheel = (code & 64) !== 0;
    const button = wheel
      ? (code & 1) === 0
        ? 'wheel-up'
        : 'wheel-down'
      : base === 0
        ? 'left'
        : base === 1
          ? 'middle'
          : base === 2
            ? 'right'
            : 'left';
    const action = wheel
      ? 'wheel'
      : releaseMarker || base === 3
        ? 'release'
        : drag
          ? 'drag'
          : 'press';
    return {
      type: 'mouse',
      action,
      button,
      x,
      y,
      ctrl,
      alt,
      shift,
    };
  }
  const tilde = /^\x1b\[(\d+)~$/.exec(sequence);
  if (tilde) {
    const name = (
      {
        '1': 'home',
        '3': 'delete',
        '4': 'end',
        '5': 'pageup',
        '6': 'pagedown',
      } as Record<string, string>
    )[tilde[1]!];
    if (name) return keyEvent(name);
  }
  return null;
}

/** Whether the suffix beginning at `at` could be an unfinished escape sequence. */
function pendingEscape(text: string, at: number): boolean {
  return /^\x1b(?:\[[\d;<]*)?$/.test(text.slice(at));
}

function nextCodePoint(text: string, index: number): { char: string; width: number } {
  const code = text.codePointAt(index) ?? 0;
  const width = code > 0xffff ? 2 : 1;
  return { char: text.slice(index, index + width), width };
}

/**
 * Decode decoded UTF-8 text into terminal events.
 *
 * When `streaming` is true, an incomplete trailing escape sequence is returned
 * in `rest` so the next chunk can complete it. Non-BMP code points remain whole
 * rather than splitting across surrogate halves.
 */
export function decodeInputText(
  text: string,
  streaming: boolean,
): { events: TuiEvent[]; rest: string } {
  const events: TuiEvent[] = [];
  for (let i = 0; i < text.length; ) {
    const ch = text[i]!;
    if (ch === '\x1B') {
      const slice = text.slice(i);
      const sgr = /^\x1b\[<\d+;\d+;\d+[Mm]/.exec(slice);
      const csi = sgr ?? /^\x1b\[(?:\d+~|[A-Za-z])/.exec(slice);
      if (csi) {
        const event = decodeCsi(csi[0]);
        if (event) events.push(event);
        i += csi[0].length;
        continue;
      }
      if (streaming && pendingEscape(text, i)) return { events, rest: slice };
      if (i + 1 < text.length) {
        const next = nextCodePoint(text, i + 1);
        events.push(keyEvent(next.char, { alt: true }));
        i += 1 + next.width;
        continue;
      }
      events.push(keyEvent('escape'));
      i++;
      continue;
    }
    const code = ch.charCodeAt(0);
    if (code === 3) {
      events.push(keyEvent('c', { ctrl: true }));
      i++;
    } else if (code === 4) {
      events.push(keyEvent('d', { ctrl: true }));
      i++;
    } else if (code === 127 || code === 8) {
      events.push(keyEvent('backspace'));
      i++;
    } else if (code === 13 || code === 10) {
      events.push(keyEvent('enter'));
      i++;
    } else if (code === 9) {
      events.push(keyEvent('tab'));
      i++;
    } else if (code >= 1 && code <= 26) {
      events.push(keyEvent(String.fromCharCode(code + 96), { ctrl: true }));
      i++;
    } else {
      const next = nextCodePoint(text, i);
      events.push(keyEvent(next.char, { text: next.char }));
      i += next.width;
    }
  }
  return { events, rest: '' };
}

/**
 * Decode one complete terminal input byte chunk into TUI input events.
 *
 * Understands printable UTF-8, common control keys, arrow/function CSI
 * sequences, and SGR mouse reporting (`CSI < code ; x ; y M/m`). SGR mouse
 * coordinates are converted to zero-based `x`/`y` values. A trailing partial
 * sequence is treated literally; `TerminalInputDecoder` and `TuiInput`
 * reassemble partial live reads.
 */
export function decodeTuiInput(bytes: Uint8Array): TuiEvent[] {
  return decodeInputText(oneShotDecoder.decode(bytes), false).events;
}

/**
 * Stateful incremental decoder that reassembles split UTF-8 code points and
 * split escape sequences across arbitrary chunk boundaries.
 */
export class TerminalInputDecoder {
  #stream = new TextDecoder();
  #partial = '';

  /** Whether an unfinished escape sequence prefix is waiting for more bytes. */
  get hasPendingEscape(): boolean {
    return this.#partial.length > 0;
  }

  /** Feed the next raw byte chunk and return all newly completed events. */
  push(bytes: Uint8Array): TuiEvent[] {
    const chunk = this.#partial + this.#stream.decode(bytes, { stream: true });
    const { events, rest } = decodeInputText(chunk, true);
    this.#partial = rest;
    return events;
  }

  /**
   * Flush a held escape prefix as literal key events without resetting the
   * UTF-8 decoder (used when the escape hold timer expires).
   */
  flushEscape(): TuiEvent[] {
    if (this.#partial.length === 0) return [];
    const held = this.#partial;
    this.#partial = '';
    return decodeInputText(held, false).events;
  }

  /** Flush any trailing UTF-8 bytes and held escape prefix at end-of-stream. */
  flush(): TuiEvent[] {
    const tail = this.#partial + this.#stream.decode(new Uint8Array(), { stream: false });
    this.#partial = '';
    if (tail.length === 0) return [];
    return decodeInputText(tail, false).events;
  }
}

/** Minimal async byte source consumed by `TuiInput`. */
export interface TerminalInputSource {
  read(options?: { signal?: AbortSignal }): Promise<ReadResult<Uint8Array>>;
}

/** Options for creating a raw terminal input reader. */
export interface TuiInputOptions {
  /** Whether to enable SGR mouse reporting while the reader is open; defaults to true. */
  mouse?: boolean;
}

/** Extended options for internal callers and deterministic tests. */
export interface InternalTuiInputOptions extends TuiInputOptions {
  /** Whether to enter raw mode on stdin; defaults to true. */
  raw?: boolean;
  /** Optional byte source override for deterministic tests or non-stdin streams. */
  source?: TerminalInputSource;
  /** Milliseconds to hold an ambiguous trailing escape prefix; defaults to 25. */
  escapeTimeoutMs?: number;
  /** Optional stdout writer override for mouse-mode sequences. */
  write?: (text: string) => void | Promise<void>;
  /** Optional raw-mode installer override. */
  enterRaw?: () => (() => void) | null;
}

/**
 * Raw terminal input reader for keyboard and mouse events.
 *
 * One reader owns stdin raw mode and its readability watch at a time. Calls to
 * `read()` are sequential: each returns one decoded event, preserving partial
 * escape sequences and UTF-8 between operating-system reads. `close()` is
 * idempotent, cancels a blocked read, disables mouse reporting when enabled,
 * and restores the terminal mode captured by the constructor.
 */
export class TuiInput {
  #restoreRaw: (() => void) | null = null;
  #closed = false;
  #queue: TuiEvent[] = [];
  #decoder = new TerminalInputDecoder();
  #pendingRead: Promise<ReadResult<Uint8Array>> | null = null;
  #abortRead = new AbortController();
  #source: TerminalInputSource;
  #write: (text: string) => void | Promise<void>;
  #escapeTimeoutMs: number;
  #mouse: boolean;
  #closedPromise: Promise<void>;
  #resolveClosed: () => void = () => {};

  /** Enter raw mode (unless `raw: false`) and optionally enable mouse reporting immediately. */
  constructor(options: InternalTuiInputOptions = {}) {
    this.#source = options.source ?? stdin();
    this.#write = options.write ?? writeStdout;
    this.#escapeTimeoutMs = options.escapeTimeoutMs ?? DEFAULT_ESCAPE_TIMEOUT_MS;
    const raw = options.raw !== false;
    if (raw) {
      const enterRaw = options.enterRaw ?? (() => enterRawMode(0));
      this.#restoreRaw = enterRaw();
    }
    this.#mouse = options.mouse !== false;
    this.#closedPromise = new Promise((resolve) => {
      this.#resolveClosed = resolve;
    });
    if (this.#mouse) void this.#write(enterMouseMode());
  }

  /** Whether this reader currently holds terminal raw mode. */
  get isRaw(): boolean {
    return this.#restoreRaw !== null;
  }

  /**
   * Turn mouse reporting on or off, returning the resulting state.
   *
   * Inline apps start without capture so the terminal keeps selection, and
   * enable it only while a pointer-driven view is on screen.
   */
  setMouse(enabled: boolean): boolean {
    if (this.#closed || enabled === this.#mouse) return this.#mouse;
    this.#mouse = enabled;
    void this.#write(enabled ? enterMouseMode() : exitMouseMode());
    return this.#mouse;
  }

  /** Read the next decoded keyboard or mouse event from the input stream. */
  async read(): Promise<TuiEvent | null> {
    while (!this.#closed) {
      const queued = this.#queue.shift();
      if (queued) return queued;
      const pending = (this.#pendingRead ??= this.#source.read({ signal: this.#abortRead.signal }));
      let result: ReadResult<Uint8Array>;
      let settledByRead = false;
      const read = pending.then(
        (value) => {
          settledByRead = true;
          return { kind: 'read' as const, value };
        },
        (error) => {
          settledByRead = true;
          if (this.#closed) return { kind: 'closed' as const };
          throw error;
        },
      );
      try {
        if (this.#decoder.hasPendingEscape) {
          const hold = loopTimeout(this.#escapeTimeoutMs);
          try {
            const settled = await Promise.race([
              read,
              hold.then(() => ({ kind: 'hold' as const })),
              this.#closedPromise.then(() => ({ kind: 'closed' as const })),
            ]);
            if (settled.kind === 'closed') return null;
            if (settled.kind === 'hold') {
              this.#queue.push(...this.#decoder.flushEscape());
              continue;
            }
            result = settled.value;
          } finally {
            hold.cancel();
          }
        } else {
          const settled = await Promise.race([
            read,
            this.#closedPromise.then(() => ({ kind: 'closed' as const })),
          ]);
          if (settled.kind === 'closed') return null;
          result = settled.value;
        }
      } finally {
        if ((settledByRead || this.#closed) && this.#pendingRead === pending) {
          this.#pendingRead = null;
        }
      }
      if (result.done) {
        const flushed = this.#decoder.flush();
        if (flushed.length === 0) return null;
        this.#queue.push(...flushed);
        continue;
      }
      this.#queue.push(...this.#decoder.push(result.value));
    }
    return null;
  }

  /** Restore raw mode and mouse reporting. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    // Abort removes the shared stdin readiness watch synchronously. Publish
    // closure only after that cleanup so a replacement reader cannot race it.
    this.#abortRead.abort(new Error('Terminal input closed'));
    this.#resolveClosed();
    if (this.#mouse) void this.#write(exitMouseMode());
    this.#restoreRaw?.();
    this.#restoreRaw = null;
  }

  /**
   * Dispose synchronously: equivalent to `close()`, so a reader can be held
   * with `using`. Repeated disposal is harmless.
   */
  [Symbol.dispose](): void {
    this.close();
  }

  /** Dispose asynchronously: equivalent to `close()`, for `await using`. */
  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }
}

/**
 * Create a raw terminal input reader for TUI applications.
 *
 * The reader enables raw mode immediately unless `raw: false` is passed. Call
 * `close()` when the application exits so terminal state is restored.
 */
export function createTuiInput(options: InternalTuiInputOptions = {}): TuiInput {
  return new TuiInput(options);
}
