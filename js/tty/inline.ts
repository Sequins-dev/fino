/**
 * fino:tty/inline — inline terminal rendering with a pinned footer.
 *
 * Where `render()` from `fino:tty/tui` takes the alternate screen and owns the
 * viewport, this renderer stays in the primary buffer. Finalized output is
 * pushed into the terminal's own scrollback — natively selectable, scrollable,
 * and still there after the process exits — while a small footer pinned to the
 * bottom rows is repainted in place. That is the shape a REPL or a coding agent
 * wants: a transcript the terminal owns, above a composer the app owns.
 *
 * The footer is a component tree, laid out through the same retained pipeline
 * `render()` uses, so focus, key dispatch and the component catalog all work
 * inside it. Only viewport ownership differs.
 *
 * Pushing history uses a DECSTBM scroll region confined to the rows above the
 * footer: the cursor parks on the last occupied history row and writes `\r\n`
 * per line, which fills any blank rows first and then scrolls the region, so
 * rows evicted off the top enter real scrollback while the footer stays put.
 * The region is always reset inside the same composed write, so an interrupted
 * process never leaves the terminal with a stale margin.
 *
 * Mouse capture is off by default. Inline mode exists so the terminal keeps
 * selection, scrolling and find; an app that needs pointer input can turn it on
 * per app or take the alternate screen for a modal overlay.
 *
 * ```ts no_run
 * import { Text } from 'fino:ui/components';
 * import { renderInline } from 'fino:tty/inline';
 *
 * const app = renderInline(() => Text({ children: ['> '] }), {
 *   onEvent(event) {
 *     if (event.type === 'key' && event.key === 'enter') app.printAbove(['committed']);
 *   },
 * });
 * ```
 */
import type { VNode } from 'fino:ui';
import { writeStdout } from '../tty.ts';
import {
  cursorTo,
  disableAutoWrap,
  enableAutoWrap,
  eraseLine,
  eraseScrollback,
  hideCursor,
  resetScrollRegion,
  showCursor,
} from '../internal/tty/bindings.ts';
import type { Frame } from 'fino:tty/frame';
import {
  composeInline,
  encodeInlineRows,
  footerTop,
  type InlineOps,
  type InlineState,
} from 'internal:tty/inline-layout';
import { createTerminalSession } from 'internal:tty/session';
import {
  layout,
  measure,
  type TerminalSize,
  type TuiEvent,
  type TuiFocus,
  type TuiInput,
} from './tui.ts';

/** Options for {@link renderInline}. */
export interface InlineOptions {
  /** Fixed width in cells; defaults to the terminal width and tracks resizes. */
  width?: number;
  /** Read keyboard input; defaults to true, and an `onEvent` handler implies it. */
  input?: boolean;
  /**
   * Capture the mouse. Defaults to false — inline mode exists to leave
   * selection, scrolling and find to the terminal.
   */
  mouse?: boolean;
  /**
   * Clamp footer growth to this many rows, always at most one less than the
   * terminal height. Defaults to 20. A taller footer keeps its last rows.
   */
  maxFooterRows?: number;
  /** Called for each decoded event no tree handler consumed. */
  onEvent?: (event: TuiEvent, app: InlineApp) => void | Promise<void>;
  /** Called after geometry is re-established at a new terminal size. */
  onResize?: (size: TerminalSize, app: InlineApp) => void;
}

/** Handle returned by {@link renderInline}. */
export interface InlineApp {
  /**
   * Commit finalized content into the terminal's scrollback, above the footer.
   *
   * A component tree is laid out at the current width and committed row by
   * row. Strings are written verbatim, so pre-wrap them: a line wider than the
   * terminal soft-wraps and evicts an extra row.
   */
  printAbove(content: VNode | string[]): void;
  /**
   * Clear the screen and the terminal's scrollback and start committing from
   * the top again.
   *
   * Rows already committed cannot be re-wrapped, so an app whose transcript
   * should follow a new terminal width has to discard and re-emit it. Anything
   * the reader had scrolled back to is lost — this is for deliberate rebuilds,
   * not routine repainting.
   */
  resetHistory(): void;
  /** Replace the footer tree, stopping any reactive root given to `renderInline`. */
  update(element: VNode): void;
  /** Current terminal size. */
  size(): TerminalSize;
  /** Rows the footer currently occupies. */
  footerRows(): number;
  /** Toggle mouse capture, returning the resulting state. */
  setMouse(enabled: boolean): boolean;
  /** The most recently laid-out footer frame. */
  frame(): Frame | null;
  /** Focus traversal over the footer's retained tree. */
  focus: TuiFocus;
  /** Raw input reader when input was enabled. */
  input?: TuiInput;
  /**
   * Clear the footer, park the cursor on the row after the last committed
   * line, and restore terminal state. Idempotent.
   *
   * Resolves once the restore has reached the terminal, so a caller that exits
   * the process immediately afterwards cannot truncate it. Letting the runtime
   * drain normally works too; awaiting only matters before `exit()`.
   */
  stop(): Promise<void>;
  /** Equivalent to `stop()`, for `await using`. Repeated disposal is harmless. */
  [Symbol.asyncDispose](): Promise<void>;
}

/**
 * Render a component tree as an inline footer above the terminal's scrollback.
 *
 * Passing a function makes the footer reactive: every signal read while
 * rendering becomes a dependency and the footer repaints when one changes.
 *
 * ```ts no_run
 * import { Text } from 'fino:ui/components';
 * import { renderInline } from 'fino:tty/inline';
 *
 * const app = renderInline(Text({ children: ['ready'] }));
 * app.printAbove(['a finished line']);
 * app.stop();
 * ```
 */
export function renderInline(
  element: VNode | (() => VNode),
  options: InlineOptions = {},
): InlineApp {
  const maxRows = Math.max(1, options.maxFooterRows ?? 20);
  let mouseOn = options.mouse === true;
  let forceNextRepaint = false;
  let app!: InlineApp;

  const footerBudget = (height: number): number => Math.max(1, Math.min(maxRows, height - 1));

  let state: InlineState = {
    width: 0,
    height: 0,
    footerRows: 1,
    historyBottom: 0,
    lastLines: [],
    cursor: null,
  };

  function flush(ops: InlineOps, stopped: boolean): void {
    if (stopped) return;
    const composed = composeInline(state, ops);
    state = composed.state;
    if (composed.out.length > 0) void writeStdout(composed.out);
  }

  const session = createTerminalSession({
    element,
    ...(options.width === undefined ? {} : { width: options.width }),
    trackResize: options.width === undefined,
    enableInput: options.input !== false || options.onEvent !== undefined,
    mouse: mouseOn,
    initialRetainedSize: (size) => ({ width: size.width, height: footerBudget(size.height) }),
    onEnter(size) {
      state = {
        width: size.width,
        height: size.height,
        footerRows: 1,
        historyBottom: 0,
        lastLines: [],
        cursor: null,
      };
      void writeStdout(disableAutoWrap());
    },
    onCommit(tree, ctx) {
      const { width, height } = ctx.size;
      const forceRepaint = forceNextRepaint;
      forceNextRepaint = false;
      // The footer is sized to the height its content asks for, not to the
      // budget: laying it out at the maximum would claim every spare row,
      // leaving the transcript one row to live in and pinning the footer to the top.
      const intrinsic = measure(tree, { width });
      const rows = Math.max(1, Math.min(intrinsic.height, footerBudget(height)));
      ctx.retained.resize({ width, height: rows });
      const frame = ctx.retained.sink.commit(tree);
      flush(
        {
          lines: encodeInlineRows(frame.rows, rows, width),
          cursor: frame.cursor ? { row: frame.cursor.row, column: frame.cursor.column } : null,
          forceRepaint,
        },
        ctx.stopped,
      );
      return frame;
    },
    onResize(next, ctx) {
      // The transcript belongs to the terminal, which has already re-wrapped
      // it. Only the footer's own geometry is ours to re-establish.
      state = {
        ...state,
        width: next.width,
        height: next.height,
        historyBottom: Math.min(state.historyBottom, Math.max(0, next.height - 1)),
        lastLines: [],
      };
      ctx.retained.resize({ width: next.width, height: footerBudget(next.height) });
      if (ctx.lastTree) {
        forceNextRepaint = true;
        session.commit(ctx.lastTree);
      }
      options.onResize?.(next, app);
    },
    ...(options.onEvent ? { onEvent: (event: TuiEvent) => options.onEvent!(event, app) } : {}),
    onRestore() {
      // Clear the footer and leave the cursor on the row after the transcript, so
      // the shell prompt lands where the app's output ended.
      let out = resetScrollRegion() + hideCursor();
      const top = footerTop(state.height, state.footerRows, state.historyBottom);
      for (let i = 0; i < state.footerRows; i++) out += cursorTo(top + i, 1) + eraseLine();
      out += cursorTo(Math.min(top, state.height), 1) + showCursor() + enableAutoWrap();
      return writeStdout(out);
    },
  });

  function repaintAll(): void {
    const last = session.lastTree();
    if (!last) return;
    forceNextRepaint = true;
    session.commit(last);
  }

  /**
   * Lay out a tree for the transcript: full width, the height its content asks
   * for.
   *
   * Committed rows are painted once and never revised, so this goes through the
   * stateless layout rather than the retained pipeline — a transcript line has
   * no identity to reconcile, nothing to focus, and no hit regions to keep.
   */
  function layoutHistory(tree: VNode): Frame {
    const { width } = session.size();
    const intrinsic = measure(tree, { width });
    return layout(tree, { width, height: Math.max(1, intrinsic.height) });
  }

  app = {
    printAbove(content: VNode | string[]): void {
      if (session.stopped) return;
      const { width } = session.size();
      let history: string[];
      if (Array.isArray(content)) {
        history = content;
      } else {
        const frame = layoutHistory(content);
        // Transcript rows may use the full width: the terminal owns them once
        // they scroll, and nothing repaints them in place afterwards.
        history = encodeInlineRows(frame.rows, frame.rows.length, width + 1);
      }
      if (history.length === 0) return;
      flush({ history }, session.stopped);
      repaintAll();
    },
    resetHistory(): void {
      if (session.stopped) return;
      void writeStdout(resetScrollRegion() + cursorTo(1, 1) + '\x1B[2J' + eraseScrollback());
      state = { ...state, historyBottom: 0, lastLines: [] };
      repaintAll();
    },
    update(next: VNode): void {
      session.update(next);
    },
    size: () => session.size(),
    footerRows: () => state.footerRows,
    setMouse(enabled: boolean): boolean {
      mouseOn = session.input ? session.input.setMouse(enabled) : false;
      return mouseOn;
    },
    frame: () => session.frame(),
    focus: session.focus,
    ...(session.input === undefined ? {} : { input: session.input }),
    stop(): Promise<void> {
      return session.stop();
    },
    [Symbol.asyncDispose](): Promise<void> {
      return this.stop();
    },
  };

  return app;
}
