/**
 * fino:tty/tui — terminal render target for `fino:ui` components.
 *
 * The terminal is a retained-mode host: the `fino:ui` reconciler maintains a
 * node tree here, a flexbox-subset layout engine measures and paints it into
 * styled-cell frames (`fino:tty/frame`), and ANSI bytes exist only at the wire
 * edge. Live rendering diffs frames row-wise, so screen writes stay
 * proportional to what changed.
 *
 * Primitives are host-neutral: `Box` (flexbox layout, padding, margin,
 * borders), `Text` (styled runs, wrapping, caret), `Spacer`, `Input`,
 * `Button`, `List`, `Scroll`, `Layer` (content painted above the normal
 * flow), and `Clickable` (focusable pointer/key behavior without visuals).
 * All accept style props (`color`, `background`, `bold`, …)
 * resolved against `fino:tty/style` tokens during layout.
 *
 * ## Layout model
 *
 * Layout uses integer terminal cells rather than browser pixels. It implements
 * row and column flex flow, optional row wrapping, fixed/min/max sizes, weighted
 * growth and shrinkage, margins, padding, gaps, alignment, clipping, and
 * out-of-flow layers. Grapheme clusters are never split across cells, and wide
 * characters occupy two cells. Unlike HTML/CSS there is no cascade, intrinsic
 * font metric, percentage sizing, grid, or automatic scrolling; overflow is
 * clipped unless a box explicitly requests visible overflow, and scroll offsets
 * are controlled by the application.
 *
 * Live apps route mouse input to the topmost painted node and bubble toward
 * its ancestors. Keys start at the focused node; Tab and Shift-Tab traverse
 * enabled `Clickable` nodes, while active overlays may opt into unfocused key
 * capture. Input reads preserve escape sequences and UTF-8 code points split
 * across operating-system reads. Unless dimensions are pinned, `render()`
 * reflows the retained tree after terminal resize notifications.
 *
 * ```ts no_run
 * /** @jsxImportSource fino:ui *\/
 * import { Box, Text, renderFrame } from 'fino:tty/tui';
 *
 * const frame = renderFrame(
 *   <Box border padding={1}><Text color="cyan">Hello</Text></Box>,
 *   { width: 20, height: 3 },
 * );
 * ```
 */
import { h, Fragment, createSignal, batch, type Props, type Sink, type VNode } from 'fino:ui';
import { writeStdout } from '../tty.ts';
import { stdin } from '../process.ts';
import { timeout as loopTimeout } from '../internal/runtime/loop.ts';
import {
  disableAutoWrap,
  enableAutoWrap,
  enterAlternateScreen,
  enterRawMode,
  exitAlternateScreen,
  hideCursor,
  showCursor,
  queryTerminalSize,
} from '../internal/tty/bindings.ts';
import { layout as layoutRetained, measure as measureRetained } from 'internal:tty/layout';
import type { Constraints, Measured } from 'internal:tty/layout';
import { lowerTui } from 'internal:tty/lower';
import type { TuiEvent, TuiInput } from 'internal:tty/input';
import { createTerminalSession, frameConstraints, retainedTerminal } from 'internal:tty/session';
import type { TerminalSize, TuiFocus } from 'internal:tty/session';
import { frameToAnsi, frameToScreen } from 'fino:tty/frame';
import type { Frame } from 'fino:tty/frame';
import type { BorderStyle, FlexChildProps, StyleProps, WrapMode } from 'fino:ui/components';

export { h, Fragment, createSignal, batch };
export type { BorderStyle, Constraints, Measured, WrapMode };
export { TuiInput, createTuiInput, decodeTuiInput } from 'internal:tty/input';
export type { TuiEvent, TuiInputOptions, TuiKeyEvent, TuiMouseEvent } from 'internal:tty/input';
export type { TerminalSize, TuiFocus } from 'internal:tty/session';
/** @internal */
export { retainedTerminal, type RetainedTerminal } from 'internal:tty/session';

/** Props accepted by `Button`. */
export interface ButtonProps extends StyleProps, FlexChildProps, Props {
  /** Text rendered inside the button brackets. */
  label?: string;
  /** Whether to draw the keyboard-focus marker. */
  focused?: boolean;
}
/** Props accepted by `List`. */
export interface ListProps extends StyleProps, FlexChildProps, Props {
  /** Rows rendered from top to bottom. */
  items: string[];
  /** Zero-based row receiving the selection marker; defaults to zero. */
  selectedIndex?: number;
}
/** Options for deterministic terminal snapshot rendering. */
export interface RenderFrameOptions {
  /** Output width in terminal cells; negative and fractional values are normalized. */
  width: number;
  /** Output height in terminal rows; negative and fractional values are normalized. */
  height: number;
}
/** Options for live fullscreen terminal rendering. */
export interface RenderOptions {
  /** Fixed viewport width; defaults to the current terminal width. */
  width?: number;
  /** Fixed viewport height; defaults to the current terminal height. */
  height?: number;
  /** Whether to create a raw input reader. An event handler also enables input. */
  input?: boolean;
  /** Whether the input reader enables SGR mouse reporting; defaults to true. */
  mouse?: boolean;
  /** Called sequentially for each decoded input event until the app stops. */
  onEvent?: (event: TuiEvent, app: TuiApp) => void | Promise<void>;
}
/** Handle returned by `render()` for updating or stopping a fullscreen app. */
export interface TuiApp {
  /** Replace the current tree and stop any reactive root previously supplied to `render()`. */
  update(element: VNode): void;
  /** Stop rendering and restore terminal screen, cursor, mouse, and raw-mode state. */
  stop(): void;
  /** Equivalent to `stop()`, for `using`. Repeated disposal is harmless. */
  [Symbol.dispose](): void;
  /** Equivalent to `stop()`, for `await using`. Repeated disposal is harmless. */
  [Symbol.asyncDispose](): Promise<void>;
  /** Raw input reader when input was enabled. */
  input?: TuiInput;
  /** The most recently painted frame. */
  frame(): Frame | null;
  /** Focus traversal and state for the retained tree. */
  focus: TuiFocus;
}

const decoder = new TextDecoder();

/** Host-neutral primitives, re-exported for existing terminal applications. */
export { Box, Clickable, Input, Layer, Rule, Scroll, Spacer, Text } from 'fino:ui/components';
export type {
  BoxProps,
  ClickableProps,
  InputProps,
  LayerProps,
  RuleProps,
  ScrollProps,
  SpacerProps,
  StyleProps,
  TextProps,
} from 'fino:ui/components';

/** Push button primitive rendered as bracketed terminal text. */
export function Button(props: ButtonProps): VNode {
  return h('button', props);
}
/** Vertical list primitive with a selected row marker. */
export function List(props: ListProps): VNode {
  return h('list', props);
}

/** Measure a terminal component tree under the supplied cell constraints. */
export function measure(element: VNode, constraints: Constraints): Measured {
  return measureRetained(lowerTui(element), constraints);
}

/** Lay out and paint a terminal component tree into a structured frame. */
export function layout(element: VNode, constraints: Constraints): Frame {
  return layoutRetained(lowerTui(element), constraints);
}

/**
 * Return the current terminal viewport size.
 *
 * The TUI host asks the terminal with `ioctl(TIOCGWINSZ)` when possible and
 * falls back to environment dimensions in non-interactive contexts.
 */
export function getTerminalSize(): TerminalSize {
  return queryTerminalSize();
}

/**
 * Measure the visible terminal viewport with an ANSI cursor-position query.
 *
 * This is slower than `getTerminalSize()` but handles terminal panes where
 * `ioctl(TIOCGWINSZ)` or environment dimensions are stale. The function enters
 * raw mode briefly, moves the cursor to a very large coordinate, asks the
 * terminal to report the clamped cursor position, restores the cursor, and
 * returns the reported row/column. If the terminal does not answer quickly, it
 * falls back to `getTerminalSize()`.
 */
export async function measureTerminalSize(): Promise<TerminalSize> {
  const fallback = getTerminalSize();
  let restoreRaw: (() => void) | null = null;
  try {
    restoreRaw = enterRawMode(0);
    await writeStdout('\x1B[s\x1B[9999;9999H\x1B[6n\x1B[u');
    const controller = new AbortController();
    const timer = loopTimeout(150);
    void timer.then(() => controller.abort(new Error('terminal size query timed out')));
    let response = '';
    while (!controller.signal.aborted) {
      const result = await stdin().read({
        maxBytes: 64,
        signal: controller.signal,
      });
      if (result.done) break;
      response += decoder.decode(result.value);
      const match = /\x1b\[(\d+);(\d+)R/.exec(response);
      if (match) {
        timer.cancel();
        const height = Number(match[1]);
        const width = Number(match[2]);
        if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
          return {
            width: Math.floor(width),
            height: Math.floor(height),
          };
        }
        break;
      }
    }
    timer.cancel();
  } catch (_) {
    return fallback;
  } finally {
    restoreRaw?.();
  }
  return fallback;
}

/**
 * Lay a tree out into a styled-cell frame without touching a terminal.
 *
 * This is the one-shot path: the tree is laid out fresh with no retained
 * state. Pass the result to `frameToAnsi()`/`frameToScreen()` from
 * `fino:tty/frame`, or use `renderFrame()` for the padded-string form.
 */
export function layoutFrame(element: VNode, options: RenderFrameOptions): Frame {
  return layout(element, frameConstraints(options));
}

/**
 * Render an element tree to a deterministic terminal frame.
 *
 * The returned string contains exactly `height` lines joined with `\n`, and
 * each line is padded or clipped to `width` cells.
 */
export function renderFrame(element: VNode, options: RenderFrameOptions): string {
  return frameToAnsi(layoutFrame(element, options));
}

/**
 * Sink that turns each committed tree into a terminal frame string.
 *
 * The frame is a complete screen image rather than a diff, so this is a
 * snapshot sink like `htmlSink()`. Pair it with `renderStatic()` to capture
 * one frame, or with `createRoot()` to drive a live screen from signals.
 *
 * ```ts no_run
 * import { createRoot } from 'fino:ui';
 * import { frameSink } from 'fino:tty/tui';
 *
 * const root = createRoot(App, frameSink({ width: 80, height: 24 }));
 * ```
 */
export function frameSink(options: RenderFrameOptions): Sink<string> {
  return {
    commit(tree: VNode): string {
      return renderFrame(tree, options);
    },
  };
}

/**
 * Sink that reconciles each committed tree into a retained terminal node tree
 * and returns the laid-out `Frame`.
 *
 * Unlike `frameSink()`, consecutive commits reuse the mounted tree, so
 * unchanged subtrees keep their measurement caches. Use this when the caller
 * needs the structured frame — cursor placement, hit regions — rather than
 * encoded text.
 */
export function terminalSink(options: RenderFrameOptions): Sink<Frame> {
  return retainedTerminal(options).sink;
}

/**
 * Render a fullscreen terminal app and return a lifecycle handle.
 *
 * This enters the alternate screen, hides the cursor, and paints frames
 * through the retained host with row-level diffing — only rows whose encoded
 * form changed are rewritten. When a frame places a caret (`Text caret` or a
 * focused `Input`), the terminal cursor is shown there.
 *
 * Passing a function instead of a tree makes the app reactive: every signal
 * read while rendering becomes a dependency, and the screen repaints when one
 * changes. `update()` remains available for callers that drive frames
 * themselves, and takes over from the reactive root when used.
 * Tree handlers receive input before `onEvent`; only unconsumed events reach
 * the fallback callback. `stop()` is idempotent and cancels a blocked input
 * read before restoring raw mode, mouse reporting, cursor state, auto-wrap,
 * and the primary screen.
 *
 * ```ts no_run
 * import { createSignal } from 'fino:ui';
 * import { Text, render } from 'fino:tty/tui';
 *
 * const ticks = createSignal(0);
 * const app = render(() => Text({ children: [String(ticks.get())] }));
 * ticks.set(1);
 * app.stop();
 * ```
 */
export function render(element: VNode | (() => VNode), options: RenderOptions = {}): TuiApp {
  let prevFrame: Frame | null = null;
  let cursorShown = false;
  let app!: TuiApp;

  const session = createTerminalSession({
    element,
    ...(options.width === undefined ? {} : { width: options.width }),
    ...(options.height === undefined ? {} : { height: options.height }),
    trackResize: options.width === undefined || options.height === undefined,
    enableInput: Boolean(options.input || options.onEvent),
    mouse: options.mouse ?? true,
    onEnter() {
      void writeStdout(enterAlternateScreen() + hideCursor() + disableAutoWrap() + '\x1B[2J');
    },
    onCommit(tree, ctx) {
      const frame = ctx.retained.sink.commit(tree);
      if (!ctx.stopped) {
        let out = frameToScreen(frame, prevFrame);
        if (frame.cursor) {
          out += `\x1b[${frame.cursor.row + 1};${frame.cursor.column + 1}H`;
          if (!cursorShown) out += showCursor();
          cursorShown = true;
        } else if (cursorShown) {
          out += hideCursor();
          cursorShown = false;
        }
        if (out.length > 0) void writeStdout(out);
      }
      prevFrame = frame;
      return frame;
    },
    onResize(next, ctx) {
      ctx.retained.resize(next);
      prevFrame = null;
      void writeStdout('\x1B[2J');
      if (ctx.lastTree) session.commit(ctx.lastTree);
    },
    ...(options.onEvent ? { onEvent: (event: TuiEvent) => options.onEvent!(event, app) } : {}),
    onRestore() {
      void writeStdout(enableAutoWrap() + showCursor() + exitAlternateScreen());
    },
  });

  app = {
    ...(session.input === undefined ? {} : { input: session.input }),
    focus: session.focus,
    frame: () => session.frame(),
    update(next: VNode): void {
      session.update(next);
    },
    stop(): void {
      session.stopSync();
    },
    [Symbol.dispose](): void {
      this.stop();
    },
    async [Symbol.asyncDispose](): Promise<void> {
      this.stop();
    },
  };

  return app;
}
