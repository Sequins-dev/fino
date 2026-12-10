/**
 * internal:tty/inline-layout — pure geometry and ANSI diff composition for inline rendering.
 *
 * Keeps the DECSTBM scroll-region math, footer placement rules, and row-wise
 * repaint diffing separate from the live session loop so placement logic stays
 * pure and directly testable without a terminal.
 *
 * @internal
 */
import {
  cursorTo,
  eraseLine,
  eraseToLineEnd,
  hideCursor,
  resetScrollRegion,
  setScrollRegion,
  showCursor,
} from './bindings.ts';
import { clipRow, rowToAnsi } from 'fino:tty/frame';
import type { Row } from 'fino:tty/frame';

/**
 * Geometry and paint state threaded through {@link composeInline}.
 *
 * `footerRows` is the height of the pinned viewport, so the footer's first row
 * is `height - footerRows + 1` once history has grown to meet it.
 * `historyBottom` is the last screen row occupied by committed history, or 0
 * when none is visible; rows between it and the footer are blank and are
 * filled before anything scrolls.
 */
export interface InlineState {
  width: number;
  height: number;
  footerRows: number;
  historyBottom: number;
  /** Footer rows as last painted, post-clip, for diffing repaints. */
  lastLines: string[];
  /** Cursor as last parked, or null while hidden. */
  cursor: { row: number; column: number } | null;
}

/** One flush worth of work for {@link composeInline}. */
export interface InlineOps {
  /** Lines to commit above the footer, oldest first. */
  history?: string[];
  /** Encoded footer rows; omit to keep the current footer. */
  lines?: string[];
  /** Where the cursor sits within the footer, or null to hide it. */
  cursor?: { row: number; column: number } | null;
  /** Repaint every footer row even when unchanged. */
  forceRepaint?: boolean;
}

function sameCursor(
  a: { row: number; column: number } | null,
  b: { row: number; column: number } | null,
): boolean {
  if (a === null || b === null) return a === b;
  return a.row === b.row && a.column === b.column;
}

/**
 * Row the footer starts on: directly below the committed history, or pinned to
 * the bottom of the screen once history has grown to meet it.
 *
 * Keeping the footer against the content is what stops a blank band from
 * opening between the transcript and the composer while the screen is still
 * filling. The footer follows the conversation down the way a shell prompt
 * follows its output, and stops when there is nowhere left to go.
 */
export function footerTop(height: number, footerRows: number, historyBottom: number): number {
  return Math.min(height - footerRows + 1, historyBottom + 1);
}

/**
 * Compose one inline flush into terminal output and the geometry it leaves.
 *
 * Pure: every decision is a function of `state` and `ops`, which is what makes
 * the placement rules testable without a terminal.
 */
export function composeInline(
  state: InlineState,
  ops: InlineOps,
): { out: string; state: InlineState } {
  const { width, height } = state;
  const oldRows = state.footerRows;
  const oldTop = footerTop(height, oldRows, state.historyBottom);
  let historyBottom = state.historyBottom;
  let out = '';

  const lines = ops.lines;
  const footerRows = lines ? Math.max(1, Math.min(lines.length, height - 1)) : oldRows;
  // The lowest row history may ever occupy: one above where the footer pins.
  const regionBottom = Math.max(1, height - footerRows);

  // A footer that just grew can overlap rows history already owns. Scroll the
  // transcript up by the overlap before anything else touches the screen.
  if (historyBottom > regionBottom) {
    const need = historyBottom - regionBottom;
    const oldRegionBottom = Math.max(regionBottom, height - oldRows);
    out +=
      setScrollRegion(1, oldRegionBottom) +
      cursorTo(oldRegionBottom, 1) +
      '\n'.repeat(need) +
      resetScrollRegion();
    historyBottom -= need;
  }

  const history = ops.history ?? [];
  if (history.length > 0) {
    out += setScrollRegion(1, regionBottom);
    let rest = history;
    // The row is cleared before the text, never after: a line exactly as wide
    // as the terminal leaves the cursor in the pending-wrap state, still on the
    // last column, and erasing to end there would delete what was just written.
    if (historyBottom === 0) {
      out += cursorTo(1, 1) + eraseToLineEnd() + (history[0] ?? '');
      historyBottom = 1;
      rest = history.slice(1);
    } else {
      out += cursorTo(Math.min(historyBottom, regionBottom), 1);
    }
    for (const line of rest) {
      out += '\r\n' + eraseToLineEnd() + line;
      historyBottom = Math.min(historyBottom + 1, regionBottom);
    }
    out += resetScrollRegion();
  }

  const top = footerTop(height, footerRows, historyBottom);
  const geometryChanged = top !== oldTop || footerRows !== oldRows;
  if (geometryChanged) {
    // Rows the footer has left behind still show its last paint. Clear the ones
    // history did not just overwrite so nothing stale can scroll away.
    for (let row = oldTop; row < oldTop + oldRows && row <= height; row++) {
      const covered = row >= top && row < top + footerRows;
      if (!covered && row > historyBottom) out += cursorTo(row, 1) + eraseLine();
    }
  }

  let lastLines = state.lastLines;
  if (lines) {
    const next = lines.slice(0, footerRows);
    while (next.length < footerRows) next.push('');
    const repaintAll = geometryChanged || ops.forceRepaint === true;
    for (let i = 0; i < next.length; i++) {
      if (repaintAll || next[i] !== lastLines[i]) {
        out += cursorTo(top + i, 1) + eraseToLineEnd() + next[i];
      }
    }
    lastLines = next;
  } else if (ops.forceRepaint === true) {
    for (let i = 0; i < lastLines.length && i < footerRows; i++) {
      out += cursorTo(top + i, 1) + eraseToLineEnd() + lastLines[i];
    }
  }

  const cursor = ops.cursor !== undefined ? ops.cursor : state.cursor;
  const cursorChanged = !sameCursor(cursor, state.cursor);
  if (out === '' && !cursorChanged) {
    return { out: '', state: { ...state, footerRows, historyBottom, lastLines, cursor } };
  }
  let final = hideCursor() + out;
  if (cursor !== null) {
    const row = Math.max(0, Math.min(cursor.row, footerRows - 1));
    const column = Math.max(0, Math.min(cursor.column, width - 1));
    final += cursorTo(top + row, column + 1) + showCursor();
  }
  return { out: final, state: { width, height, footerRows, historyBottom, lastLines, cursor } };
}

/**
 * Encode frame rows for the footer or transcript.
 *
 * Footer rows stop one column short of the terminal and are erased rather than
 * padded so the terminal does not mark them as soft-wrapped during resize.
 */
export function encodeInlineRows(rows: readonly Row[], count: number, width: number): string[] {
  const cell = Math.max(1, width - 1);
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const row = rows[i];
    out.push(row === undefined ? '' : rowToAnsi(clipRow(row, cell)));
  }
  return out;
}
