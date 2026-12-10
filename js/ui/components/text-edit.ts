/**
 * Pure text-edit reducers and reusable controlled state helpers.
 *
 * @internal
 */
import { createSignal } from 'fino:ui';
import type { Signal } from 'fino:ui';
import type { TextSelection, UiKeyEvent } from 'fino:ui/components';

/** Value, caret, and selection consumed and returned by text reducers. */
export interface TextEditState {
  value: string;
  caret: number;
  selection?: TextSelection | null;
}

function previousBoundary(value: string, index: number): number {
  if (index <= 0) return 0;
  const low = value.charCodeAt(index - 1);
  const high = index >= 2 ? value.charCodeAt(index - 2) : 0;
  const pair = low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff;
  return index - (pair ? 2 : 1);
}

function nextBoundary(value: string, index: number): number {
  if (index >= value.length) return value.length;
  const code = value.codePointAt(index) ?? 0;
  return index + (code > 0xffff ? 2 : 1);
}

function isWordChar(char: string): boolean {
  return /[A-Za-z0-9_]/.test(char);
}

function wordLeft(value: string, from: number): number {
  let at = from;
  while (at > 0 && !isWordChar(value[at - 1]!)) at--;
  while (at > 0 && isWordChar(value[at - 1]!)) at--;
  return at;
}

function wordRight(value: string, from: number): number {
  let at = from;
  while (at < value.length && !isWordChar(value[at]!)) at++;
  while (at < value.length && isWordChar(value[at]!)) at++;
  return at;
}

function lineStart(value: string, from: number): number {
  const at = value.lastIndexOf('\n', from - 1);
  return at === -1 ? 0 : at + 1;
}

function lineEnd(value: string, from: number): number {
  const at = value.indexOf('\n', from);
  return at === -1 ? value.length : at;
}

function moveVertical(value: string, position: number, direction: -1 | 1): number {
  const column = position - lineStart(value, position);
  if (direction === -1) {
    const start = lineStart(value, position);
    if (start === 0) return position;
    const previous = lineStart(value, start - 1);
    return previous + Math.min(column, start - 1 - previous);
  }
  const end = lineEnd(value, position);
  if (end === value.length) return position;
  const next = end + 1;
  return next + Math.min(column, lineEnd(value, next) - next);
}

/** Normalized per-key edit snapshot supporting caret motion, deletion, and insertion. */
export class EditContext {
  readonly value: string;
  readonly caret: number;
  readonly selection: TextSelection | null;
  readonly anchor: number;
  readonly alt: boolean;
  readonly shift: boolean;
  readonly key: string;
  readonly text: string | undefined;

  constructor(init: {
    value: string;
    caret: number;
    selection: TextSelection | null;
    anchor: number;
    alt: boolean;
    shift: boolean;
    key: string;
    text?: string | undefined;
  }) {
    this.value = init.value;
    this.caret = init.caret;
    this.selection = init.selection;
    this.anchor = init.anchor;
    this.alt = init.alt;
    this.shift = init.shift;
    this.key = init.key;
    this.text = init.text;
  }

  /** Build a normalized edit context from `state` and `event`, or `null` for ctrl chords. */
  static from(state: TextEditState, event: UiKeyEvent): EditContext | null {
    if (event.ctrl) return null;
    const value = state.value;
    const caret = Math.max(0, Math.min(value.length, state.caret));
    const raw = state.selection ?? null;
    const selection =
      raw === null || raw.start === raw.end
        ? null
        : {
            start: Math.max(0, Math.min(value.length, Math.min(raw.start, raw.end))),
            end: Math.max(0, Math.min(value.length, Math.max(raw.start, raw.end))),
          };
    return new EditContext({
      value,
      caret,
      selection,
      anchor:
        selection === null ? caret : caret === selection.start ? selection.end : selection.start,
      alt: event.alt === true,
      shift: event.shift === true,
      key:
        event.alt === true && event.key === 'b'
          ? 'left'
          : event.alt === true && event.key === 'f'
            ? 'right'
            : event.key,
      text: event.text,
    });
  }

  /** Move the caret to `target`, extending selection when `shift` is held. */
  moved(target: number): TextEditState {
    if (!this.shift) return { value: this.value, caret: target, selection: null };
    return {
      value: this.value,
      caret: target,
      selection:
        target === this.anchor
          ? null
          : { start: Math.min(this.anchor, target), end: Math.max(this.anchor, target) },
    };
  }

  /** Delete the half-open slice `[start, end)`. */
  removed(start: number, end: number): TextEditState {
    if (end <= start) return { value: this.value, caret: this.caret, selection: null };
    return {
      value: this.value.slice(0, start) + this.value.slice(end),
      caret: start,
      selection: null,
    };
  }

  /** Insert `text`, replacing the active selection if one exists. */
  inserted(text: string): TextEditState {
    const start = this.selection?.start ?? this.caret;
    const end = this.selection?.end ?? this.caret;
    return {
      value: this.value.slice(0, start) + text + this.value.slice(end),
      caret: start + text.length,
      selection: null,
    };
  }

  /** Apply shared horizontal motion and deletion keys (`left`, `right`, `backspace`, `delete`). */
  horizontalEdit(): TextEditState | null {
    const { alt, caret, key, selection, value } = this;
    if (key === 'left') {
      if (!this.shift && !alt && selection !== null) return this.moved(selection.start);
      return this.moved(alt ? wordLeft(value, caret) : previousBoundary(value, caret));
    }
    if (key === 'right') {
      if (!this.shift && !alt && selection !== null) return this.moved(selection.end);
      return this.moved(alt ? wordRight(value, caret) : nextBoundary(value, caret));
    }
    if (key === 'backspace') {
      if (selection !== null) return this.removed(selection.start, selection.end);
      return this.removed(alt ? wordLeft(value, caret) : previousBoundary(value, caret), caret);
    }
    if (key === 'delete') {
      if (selection !== null) return this.removed(selection.start, selection.end);
      return this.removed(caret, alt ? wordRight(value, caret) : nextBoundary(value, caret));
    }
    return null;
  }

  /** Reduce this context using single-line input semantics. */
  applySingleLine(): TextEditState | null {
    const horizontal = this.horizontalEdit();
    if (horizontal !== null) return horizontal;
    if (this.key === 'home') return this.moved(0);
    if (this.key === 'end') return this.moved(this.value.length);
    if (!this.alt && this.text !== undefined && this.text.length > 0 && this.key !== 'enter') {
      return this.inserted(this.text);
    }
    return null;
  }

  /** Reduce this context using multi-line textarea semantics. */
  applyMultiLine(): TextEditState | null {
    const horizontal = this.horizontalEdit();
    if (horizontal !== null) return horizontal;
    if (this.key === 'up') return this.moved(moveVertical(this.value, this.caret, -1));
    if (this.key === 'down') return this.moved(moveVertical(this.value, this.caret, 1));
    if (this.key === 'home') return this.moved(lineStart(this.value, this.caret));
    if (this.key === 'end') return this.moved(lineEnd(this.value, this.caret));
    if (!this.alt && this.key === 'enter') return this.inserted('\n');
    if (!this.alt && this.text !== undefined && this.text.length > 0) {
      return this.inserted(this.text);
    }
    return null;
  }
}

/** Apply one key to a single-line edit state, or return `null` when unhandled. */
export function applyTextEdit(state: TextEditState, event: UiKeyEvent): TextEditState | null {
  return EditContext.from(state, event)?.applySingleLine() ?? null;
}

/** Apply one key to a multi-line edit state, or return `null` when unhandled. */
export function applyTextAreaEdit(state: TextEditState, event: UiKeyEvent): TextEditState | null {
  return EditContext.from(state, event)?.applyMultiLine() ?? null;
}

/** Reusable controlled state returned by {@link createTextField} and {@link createTextArea}. */
export interface TextEditController {
  /** Current value. */
  readonly value: Signal<string>;
  /** Current caret offset. */
  readonly caret: Signal<number>;
  /** Current selection. */
  readonly selection: Signal<TextSelection | null>;
  /** Replace the complete edit state. */
  set(value: string, caret?: number, selection?: TextSelection | null): void;
  /** Apply one key through the controller's reducer. */
  apply(event: UiKeyEvent): boolean;
}

/** Reactive text-edit buffer backing single-line fields and multi-line text areas. */
export class TextEditBuffer implements TextEditController {
  readonly value: Signal<string>;
  readonly caret: Signal<number>;
  readonly selection: Signal<TextSelection | null>;
  readonly #reduce: (state: TextEditState, event: UiKeyEvent) => TextEditState | null;

  constructor(
    initial: string,
    reduce: (state: TextEditState, event: UiKeyEvent) => TextEditState | null,
  ) {
    this.value = createSignal(initial);
    this.caret = createSignal(initial.length);
    this.selection = createSignal<TextSelection | null>(null);
    this.#reduce = reduce;
  }

  /** Create a single-line buffer. */
  static singleLine(initial = ''): TextEditBuffer {
    return new TextEditBuffer(initial, applyTextEdit);
  }

  /** Create a multi-line buffer. */
  static multiLine(initial = ''): TextEditBuffer {
    return new TextEditBuffer(initial, applyTextAreaEdit);
  }

  /** Replace the complete edit state, clamping `caret` to `[0, next.length]`. */
  readonly set = (next: string, at?: number, range?: TextSelection | null): void => {
    this.value.set(next);
    this.caret.set(Math.max(0, Math.min(next.length, at ?? next.length)));
    this.selection.set(range ?? null);
  };

  /** Apply one key event through the buffer's reducer, returning whether it was handled. */
  readonly apply = (event: UiKeyEvent): boolean => {
    const next = this.#reduce(
      { value: this.value.get(), caret: this.caret.get(), selection: this.selection.get() },
      event,
    );
    if (next === null) return false;
    this.set(next.value, next.caret, next.selection);
    return true;
  };
}

/** Create persistent state for a single-line {@link TextInput}. */
export function createTextField(initial = ''): TextEditController {
  return TextEditBuffer.singleLine(initial);
}

/** Create persistent state for a multi-line {@link TextArea}. */
export function createTextArea(initial = ''): TextEditController {
  return TextEditBuffer.multiLine(initial);
}
