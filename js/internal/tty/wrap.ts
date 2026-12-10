/**
 * internal:tty/wrap — styled segment word and grapheme wrapper.
 *
 * Splits styled `Segment` runs into grapheme `Piece` entries with display
 * widths and source code-point offsets, breaks them into lines under `word`,
 * `char`, or `none` modes (always breaking on hard newlines), and compacts
 * each line back into a styled `Row`.
 *
 * @internal
 */
import { EMPTY_STYLE } from 'fino:tty/style';
import type { Style } from 'fino:tty/style';
import { graphemes, clusterWidth } from 'fino:tty/frame';
import type { Row, Segment } from 'fino:tty/frame';
import type { WrapMode } from 'fino:ui/components';

/** A single grapheme cluster annotated with display width, style, and source offset. */
export interface Piece {
  cluster: string;
  width: number;
  style: Style;
  space: boolean;
  newline: boolean;
  /** Character offset (in code points) of this cluster in the source text. */
  offset: number;
  chars: number;
}

/** Expand styled segments into grapheme pieces starting at `startOffset`. */
export function toPieces(segments: readonly Segment[], startOffset: number): Piece[] {
  const pieces: Piece[] = [];
  let offset = startOffset;
  for (const segment of segments) {
    for (const cluster of graphemes(segment.text)) {
      const chars = Array.from(cluster).length;
      pieces.push({
        cluster,
        width: cluster === '\n' ? 0 : clusterWidth(cluster),
        style: segment.style,
        space: cluster === ' ',
        newline: cluster === '\n',
        offset,
        chars,
      });
      offset += chars;
    }
  }
  return pieces;
}

/** Break a sequence of pieces into lines constrained to `width` cells under `mode`. */
export function breakPieces(pieces: Piece[], width: number, mode: WrapMode): Piece[][] {
  const lines: Piece[][] = [];
  let line: Piece[] = [];
  let lineWidth = 0;

  function push(): void {
    lines.push(line);
    line = [];
    lineWidth = 0;
  }

  for (const piece of pieces) {
    if (piece.newline) {
      push();
      continue;
    }
    if (mode === 'none') {
      line.push(piece);
      lineWidth += piece.width;
      continue;
    }
    if (lineWidth + piece.width > width) {
      if (mode === 'word') {
        let breakAt = -1;
        for (let j = line.length - 1; j >= 0; j--) {
          if (line[j]!.space) {
            breakAt = j;
            break;
          }
        }
        if (piece.space) {
          push();
          continue;
        }
        if (breakAt >= 0) {
          const carried = line.slice(breakAt + 1);
          line = line.slice(0, breakAt);
          push();
          line = carried;
          lineWidth = 0;
          for (const c of line) lineWidth += c.width;
        } else {
          push();
        }
      } else {
        push();
      }
    }
    if (!(line.length === 0 && piece.space && mode === 'word' && lines.length > 0)) {
      line.push(piece);
      lineWidth += piece.width;
    }
  }
  push();
  return lines;
}

/** Merge adjacent equal-style pieces back into a styled `Row`. */
export function piecesToRow(entries: Piece[]): Row {
  const segments: Segment[] = [];
  let text = '';
  let w = 0;
  let style: Style = EMPTY_STYLE;
  let total = 0;
  for (const piece of entries) {
    if (piece.style !== style && text.length > 0) {
      segments.push({ text, width: w, style });
      text = '';
      w = 0;
    }
    style = piece.style;
    text += piece.cluster;
    w += piece.width;
    total += piece.width;
  }
  if (text.length > 0) segments.push({ text, width: w, style });
  return { segments, width: total };
}

/** Wrap styled segments to a cell width. Hard newlines always break. */
export function wrapSegments(segments: readonly Segment[], width: number, mode: WrapMode): Row[] {
  if (width <= 0) return [{ segments: [], width: 0 }];
  return breakPieces(toPieces(segments, 0), width, mode).map(piecesToRow);
}
