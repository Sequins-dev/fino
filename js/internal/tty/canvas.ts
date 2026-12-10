/**
 * internal:tty/canvas — 2D terminal cell buffer with clipping and frame compaction.
 *
 * `Canvas` is the intermediate paint surface for terminal layout: callers write
 * styled grapheme clusters (width 1 or 2), fill background rectangles, push and
 * pop clip regions, record hit-test rectangles, and place the cursor. Calling
 * `toFrame()` compacts adjacent cells with identical styles into `Segment` runs
 * and trims trailing unstyled spaces.
 *
 * No ANSI escape sequences are emitted here; styles remain structured `Style`
 * objects until a frame is encoded at the output edge.
 *
 * @internal
 */
import { EMPTY_STYLE, mergeStyle } from 'fino:tty/style';
import type { Style } from 'fino:tty/style';
import { graphemes, clusterWidth } from 'fino:tty/frame';
import type { CursorPlacement, Frame, HitRect, Rect, Row, Segment } from 'fino:tty/frame';

interface Cell {
  text: string;
  width: 0 | 1 | 2;
  style: Style;
}

/** Paint surface: a grid of cells with clipping, compacted to a Frame. */
export class Canvas {
  readonly width: number;
  readonly height: number;
  #cells: Cell[][];
  #clips: Rect[] = [];
  #hits: HitRect[] = [];
  #cursor: CursorPlacement | null = null;

  constructor(width: number, height: number) {
    this.width = Math.max(0, width);
    this.height = Math.max(0, height);
    this.#cells = Array.from({ length: this.height }, () =>
      Array.from({ length: this.width }, () => ({
        text: ' ',
        width: 1 as const,
        style: EMPTY_STYLE,
      })),
    );
    this.#clips.push({ x: 0, y: 0, width: this.width, height: this.height });
  }

  get clip(): Rect {
    return this.#clips[this.#clips.length - 1]!;
  }

  clipPush(rect: Rect): void {
    const current = this.clip;
    const x1 = Math.max(current.x, rect.x);
    const y1 = Math.max(current.y, rect.y);
    const x2 = Math.min(current.x + current.width, rect.x + rect.width);
    const y2 = Math.min(current.y + current.height, rect.y + rect.height);
    this.#clips.push({ x: x1, y: y1, width: Math.max(0, x2 - x1), height: Math.max(0, y2 - y1) });
  }

  clipPop(): void {
    if (this.#clips.length > 1) this.#clips.pop();
  }

  #inClip(x: number, y: number): boolean {
    const clip = this.clip;
    return x >= clip.x && x < clip.x + clip.width && y >= clip.y && y < clip.y + clip.height;
  }

  #clearWideAt(row: Cell[], x: number): void {
    const cell = row[x];
    if (!cell) return;
    if (cell.width === 0 && x > 0) {
      row[x - 1] = { text: ' ', width: 1, style: row[x - 1]!.style };
      row[x] = { text: ' ', width: 1, style: cell.style };
    } else if (cell.width === 2 && x + 1 < row.length) {
      row[x] = { text: ' ', width: 1, style: cell.style };
      row[x + 1] = { text: ' ', width: 1, style: row[x + 1]!.style };
    }
  }

  /** Apply a background style to every cell of a rect. */
  fill(rect: Rect, style: Style): void {
    if (style === EMPTY_STYLE) return;
    for (let y = rect.y; y < rect.y + rect.height; y++) {
      if (y < 0 || y >= this.height) continue;
      const row = this.#cells[y]!;
      for (let x = rect.x; x < rect.x + rect.width; x++) {
        if (x < 0 || x >= this.width || !this.#inClip(x, y)) continue;
        const cell = row[x]!;
        row[x] = { text: cell.text, width: cell.width, style: mergeStyle(style, cell.style) };
      }
    }
  }

  /** Write one styled character (cluster) at a cell position. */
  put(x: number, y: number, cluster: string, width: 1 | 2, style: Style): void {
    if (y < 0 || y >= this.height || x < 0 || x + width > this.width) return;
    if (!this.#inClip(x, y) || (width === 2 && !this.#inClip(x + 1, y))) return;
    const row = this.#cells[y]!;
    this.#clearWideAt(row, x);
    if (width === 2) this.#clearWideAt(row, x + 1);
    row[x] = { text: cluster, width, style };
    if (width === 2) row[x + 1] = { text: '', width: 0, style };
  }

  /** Draw pre-wrapped rows at an origin. */
  draw(x: number, y: number, rows: readonly Row[]): void {
    for (let r = 0; r < rows.length; r++) {
      let cx = x;
      for (const segment of rows[r]!.segments) {
        for (const cluster of graphemes(segment.text)) {
          const w = clusterWidth(cluster);
          if (w === 0) continue;
          this.put(cx, y + r, cluster, w, segment.style);
          cx += w;
        }
      }
    }
  }

  markHit(id: string, rect: Rect, depth: number): void {
    this.#hits.push({ id, depth, ...rect });
  }

  setCursor(placement: CursorPlacement): void {
    this.#cursor = placement;
  }

  /** Compact cells into a frame: adjacent equal-style cells merge, trailing default blanks trim. */
  toFrame(): Frame {
    const rows: Row[] = [];
    for (const cells of this.#cells) {
      let end = cells.length;
      while (end > 0) {
        const cell = cells[end - 1]!;
        if (cell.text === ' ' && cell.width === 1 && cell.style === EMPTY_STYLE) end--;
        else break;
      }
      const segments: Segment[] = [];
      let text = '';
      let width = 0;
      let style: Style = EMPTY_STYLE;
      for (let x = 0; x < end; x++) {
        const cell = cells[x]!;
        if (cell.width === 0) continue;
        if (cell.style !== style && text.length > 0) {
          segments.push({ text, width, style });
          text = '';
          width = 0;
        }
        style = cell.style;
        text += cell.text;
        width += cell.width;
      }
      if (text.length > 0) segments.push({ text, width, style });
      let total = 0;
      for (const segment of segments) total += segment.width;
      rows.push({ segments, width: total });
    }
    return {
      width: this.width,
      height: this.height,
      rows,
      cursor: this.#cursor,
      hits: this.#hits,
    };
  }
}
