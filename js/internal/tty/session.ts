/**
 * internal:tty/session — shared interactive terminal session lifecycle.
 *
 * Owns the retained terminal pipeline, reactive/static root mounting, resize
 * tracking, spinner-clock lifetime, raw input event dispatch, focus facade, and
 * idempotent teardown shared by fullscreen `render()` (`fino:tty/tui`) and
 * inline `renderInline()` (`fino:tty/inline`).
 *
 * @internal
 */
import { createRenderer, createRoot, type Root, type Sink, type VNode } from 'fino:ui';
import type { Frame } from 'fino:tty/frame';
import { onResize, queryTerminalSize } from './bindings.ts';
import { TuiDispatcher } from './events.ts';
import { createTerminalRoot, terminalHost } from './host.ts';
import { createTuiInput, type TuiEvent, type TuiInput, type TuiInputOptions } from './input.ts';
import { layout as layoutRetained, type Constraints } from './layout.ts';
import { holdSpinnerClock, lowerTui } from './lower.ts';

/** Current terminal viewport size in character cells. */
export interface TerminalSize {
  /** Viewport columns. */
  width: number;
  /** Viewport rows. */
  height: number;
}

/** Focus control surface exposed by a live terminal session. */
export interface TuiFocus {
  /** Signal carrying the focused node's `id`, for components to render focus. */
  readonly focusedId: { get(): string | null };
  /** Move focus to the next enabled focusable node. */
  next(): boolean;
  /** Move focus to the previous enabled focusable node. */
  prev(): boolean;
  /** Focus the enabled node with `id`, returning whether it was found. */
  focus(id: string): boolean;
  /** Clear the current focus. */
  blur(): void;
}

/** Retained terminal rendering pipeline: lower, reconcile, dispatch, and lay out. */
export interface RetainedTerminal {
  readonly sink: Sink<Frame>;
  readonly dispatcher: TuiDispatcher;
  resize(options: TerminalSize): void;
}

/** Normalize frame dimensions into non-negative integer constraints. */
export function frameConstraints(options: TerminalSize): Required<Constraints> {
  return {
    width: Math.max(0, Math.floor(options.width)),
    height: Math.max(0, Math.floor(options.height)),
  };
}

function emptyFrame(constraints: Required<Constraints>): Frame {
  return {
    ...constraints,
    rows: [],
    cursor: null,
    hits: [],
  };
}

/**
 * Build the retained terminal pipeline: lower, reconcile, dispatch, lay out.
 *
 * Shared by fullscreen and inline renderers so they differ only in viewport
 * ownership, never in how a tree becomes a frame.
 */
export function retainedTerminal(options: TerminalSize): RetainedTerminal {
  let constraints = frameConstraints(options);
  const root = createTerminalRoot();
  const renderer = createRenderer(terminalHost());
  const dispatcher = new TuiDispatcher(root);
  return {
    dispatcher,
    sink: {
      commit(tree: VNode): Frame {
        renderer.render(lowerTui(tree), root);
        dispatcher.reconcile();
        const node = root.children[0];
        return node === undefined ? emptyFrame(constraints) : layoutRetained(node, constraints);
      },
    },
    resize(next: TerminalSize): void {
      constraints = frameConstraints(next);
    },
  };
}

/** Minimal input handle required by `TerminalSession`. */
export interface SessionInput {
  read(): Promise<TuiEvent | null>;
  setMouse(enabled: boolean): boolean;
  close(): void;
}

/** Context handed to session callbacks. */
export interface TerminalSessionContext {
  readonly retained: RetainedTerminal;
  readonly stopped: boolean;
  readonly size: TerminalSize;
  readonly lastTree: VNode | null;
  readonly lastFrame: Frame | null;
}

/** Configuration for {@link createTerminalSession}. */
export interface TerminalSessionOptions<TInput extends SessionInput = TuiInput> {
  /** Component tree or reactive thunk mounted in the session. */
  element: VNode | (() => VNode);
  /** Fixed viewport width; defaults to the terminal width. */
  width?: number;
  /** Fixed viewport height; defaults to the terminal height. */
  height?: number;
  /** Whether to listen for terminal resize events. */
  trackResize: boolean;
  /** Whether to open an input reader for the session. */
  enableInput: boolean;
  /** Initial mouse reporting state when input is enabled. */
  mouse: boolean;
  /** Optional initial retained layout height override (used by inline footers). */
  initialRetainedSize?: (size: TerminalSize) => TerminalSize;
  /** Invoked synchronously before mounting the initial tree. */
  onEnter?: (size: TerminalSize) => void;
  /** Commit one rendered tree and paint it to the terminal. */
  onCommit: (tree: VNode, ctx: TerminalSessionContext) => Frame;
  /** Invoked when the terminal size changes. */
  onResize?: (next: TerminalSize, ctx: TerminalSessionContext) => void;
  /** Invoked for decoded input events not consumed by any tree handler. */
  onEvent?: (event: TuiEvent) => void | Promise<void>;
  /** Invoked when the background input loop encounters an uncaught error. */
  onError?: (error: unknown) => void;
  /** Invoked once during teardown to restore terminal screen/cursor state. */
  onRestore: () => void | Promise<void>;
  /** Injectable terminal size query (defaults to `queryTerminalSize`). */
  querySize?: () => TerminalSize;
  /** Injectable resize subscriber (defaults to `onResize`). */
  subscribeResize?: (cb: (size: TerminalSize) => void) => () => void;
  /** Injectable spinner clock hold (defaults to `holdSpinnerClock`). */
  holdClock?: () => () => void;
  /** Injectable input reader factory (defaults to `createTuiInput`). */
  createInput?: (options: TuiInputOptions) => TInput;
}

/** Running interactive terminal session handle. */
export interface TerminalSession<TInput extends SessionInput = TuiInput> {
  readonly retained: RetainedTerminal;
  readonly focus: TuiFocus;
  readonly input: TInput | undefined;
  readonly stopped: boolean;
  size(): TerminalSize;
  frame(): Frame | null;
  lastTree(): VNode | null;
  commit(tree: VNode): Frame;
  update(tree: VNode): void;
  stop(): Promise<void>;
  stopSync(): void;
}

/**
 * Start a managed interactive terminal session.
 *
 * Acquires the spinner clock, optionally opens raw input, mounts either a
 * reactive root or a static tree, tracks terminal resizes, dispatches input
 * events (tree handlers first, then fallback `onEvent`), and guarantees
 * idempotent restoration even if initial mount throws.
 */
export function createTerminalSession<TInput extends SessionInput = TuiInput>(
  options: TerminalSessionOptions<TInput>,
): TerminalSession<TInput> {
  const querySize = options.querySize ?? queryTerminalSize;
  const subscribeResize = options.subscribeResize ?? onResize;
  const holdClock = options.holdClock ?? holdSpinnerClock;
  const makeInput =
    options.createInput ?? ((opts: TuiInputOptions) => createTuiInput(opts) as unknown as TInput);

  const initial = querySize();
  let width = options.width ?? initial.width;
  let height = options.height ?? initial.height;
  let stopped = false;
  let restored = false;
  let restoreDone: Promise<void> = Promise.resolve();
  let stopResize: (() => void) | null = null;
  let root: Root<Frame> | null = null;
  let lastTree: VNode | null = null;
  let lastFrame: Frame | null = null;

  const input = options.enableInput ? makeInput({ mouse: options.mouse }) : undefined;
  const retainedSize = options.initialRetainedSize?.({ width, height }) ?? { width, height };
  const retained = retainedTerminal(retainedSize);
  const dispatcher = retained.dispatcher;
  const releaseSpinnerClock = holdClock();

  const ctx: TerminalSessionContext = {
    retained,
    get stopped(): boolean {
      return stopped;
    },
    get size(): TerminalSize {
      return { width, height };
    },
    get lastTree(): VNode | null {
      return lastTree;
    },
    get lastFrame(): Frame | null {
      return lastFrame;
    },
  };

  const restore = (): Promise<void> => {
    if (restored) return restoreDone;
    restored = true;
    stopResize?.();
    stopResize = null;
    input?.close();
    releaseSpinnerClock();
    restoreDone = Promise.resolve(options.onRestore());
    return restoreDone;
  };

  const commit = (tree: VNode): Frame => {
    lastTree = tree;
    const frame = options.onCommit(tree, ctx);
    lastFrame = frame;
    return frame;
  };

  const sink: Sink<Frame> = { commit };

  try {
    options.onEnter?.({ width, height });
    if (typeof options.element === 'function') root = createRoot(options.element, sink);
    else commit(options.element);
    if (options.trackResize) {
      stopResize = subscribeResize((next) => {
        if (stopped) return;
        const nextWidth = options.width ?? next.width;
        const nextHeight = options.height ?? next.height;
        if (nextWidth === width && nextHeight === height) return;
        width = nextWidth;
        height = nextHeight;
        options.onResize?.({ width, height }, ctx);
      });
    }
  } catch (error) {
    stopped = true;
    root?.dispose();
    root = null;
    void restore();
    throw error;
  }

  const focus: TuiFocus = {
    focusedId: dispatcher.focusedId,
    next: () => dispatcher.focusNext(),
    prev: () => dispatcher.focusPrev(),
    focus: (id: string) => dispatcher.focusId(id),
    blur: () => dispatcher.blur(),
  };

  const stop = (): Promise<void> => {
    if (stopped) return restoreDone;
    stopped = true;
    try {
      root?.dispose();
    } finally {
      root = null;
    }
    return restore();
  };

  if (input) {
    void (async () => {
      try {
        while (!stopped) {
          const event = await input.read();
          if (event === null) break;
          // Handlers on the tree see the event first; `onEvent` receives only
          // what no handler consumed.
          if (dispatcher.dispatch(event)) continue;
          await options.onEvent?.(event);
        }
      } catch (error) {
        if (!stopped) {
          try {
            await stop();
          } catch {
            // Never allow teardown errors to escape the background input loop.
          }
          try {
            options.onError?.(error);
          } catch {
            // Never allow an error observer to cause an unhandled rejection.
          }
        }
      }
    })();
  }

  return {
    retained,
    focus,
    input,
    get stopped(): boolean {
      return stopped;
    },
    size: () => ({ width, height }),
    frame: () => lastFrame,
    lastTree: () => lastTree,
    commit,
    update(next: VNode): void {
      root?.dispose();
      root = null;
      commit(next);
    },
    stop,
    stopSync(): void {
      void stop();
    },
  };
}
