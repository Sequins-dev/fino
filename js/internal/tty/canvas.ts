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

const ASCII_CHARS: readonly string[] = Array.from({ length: 128 }, (_, i) =>
  String.fromCharCode(i),
);

/** Paint surface: a grid of cells with clipping, compacted to a Frame. */
export class Canvas {
  readonly width: number;
  readonly height: number;
  #text: string[];
  #width: Uint8Array;
  #style: Style[];
  #clips: Rect[] = [];
  #hits: HitRect[] = [];
  #cursor: CursorPlacement | null = null;

  constructor(width: number, height: number) {
    this.width = Math.max(0, width);
    this.height = Math.max(0, height);
    const total = this.width * this.height;
    this.#text = new Array<string>(total).fill(' ');
    this.#width = new Uint8Array(total).fill(1);
    this.#style = new Array<Style>(total).fill(EMPTY_STYLE);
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

  #clearWideAt(rowBase: number, x: number): void {
    const idx = rowBase + x;
    const w = this.#width[idx]!;
    if (w === 0 && x > 0) {
      this.#text[idx - 1] = ' ';
      this.#width[idx - 1] = 1;
      this.#text[idx] = ' ';
      this.#width[idx] = 1;
    } else if (w === 2 && x + 1 < this.width) {
      this.#text[idx] = ' ';
      this.#width[idx] = 1;
      this.#text[idx + 1] = ' ';
      this.#width[idx + 1] = 1;
    }
  }

  /** Apply a background style to every cell of a rect. */
  fill(rect: Rect, style: Style): void {
    if (style === EMPTY_STYLE) return;
    const clip = this.clip;
    const x1 = Math.max(0, rect.x, clip.x);
    const y1 = Math.max(0, rect.y, clip.y);
    const x2 = Math.min(this.width, rect.x + rect.width, clip.x + clip.width);
    const y2 = Math.min(this.height, rect.y + rect.height, clip.y + clip.height);
    if (x1 >= x2 || y1 >= y2) return;
    const styles = this.#style;
    const stride = this.width;
    let lastIn: Style | undefined;
    let lastOut: Style = style;
    for (let y = y1; y < y2; y++) {
      const rowBase = y * stride;
      for (let x = x1; x < x2; x++) {
        const idx = rowBase + x;
        const cur = styles[idx]!;
        if (cur !== lastIn) {
          lastIn = cur;
          lastOut = mergeStyle(style, cur);
        }
        styles[idx] = lastOut;
      }
    }
  }

  /** Write one styled character (cluster) at a cell position. */
  put(x: number, y: number, cluster: string, width: 1 | 2, style: Style): void {
    const clip = this.clip;
    if (y < clip.y || y >= clip.y + clip.height || x < clip.x || x + width > clip.x + clip.width) {
      return;
    }
    const rowBase = y * this.width;
    const idx = rowBase + x;
    if (this.#width[idx] !== 1) this.#clearWideAt(rowBase, x);
    if (width === 2 && this.#width[idx + 1] !== 1) this.#clearWideAt(rowBase, x + 1);
    this.#text[idx] = cluster;
    this.#width[idx] = width;
    this.#style[idx] = style;
    if (width === 2) {
      this.#text[idx + 1] = '';
      this.#width[idx + 1] = 0;
      this.#style[idx + 1] = style;
    }
  }

  /** Draw pre-wrapped rows at an origin. */
  draw(x: number, y: number, rows: readonly Row[]): void {
    const clip = this.clip;
    const clipX1 = clip.x;
    const clipX2 = clip.x + clip.width;
    const clipY1 = clip.y;
    const clipY2 = clip.y + clip.height;
    const stride = this.width;
    const texts = this.#text;
    const widths = this.#width;
    const styles = this.#style;
    for (let r = 0; r < rows.length; r++) {
      const ry = y + r;
      if (ry < clipY1 || ry >= clipY2) continue;
      const rowBase = ry * stride;
      let cx = x;
      const segs = rows[r]!.segments;
      for (let si = 0; si < segs.length; si++) {
        const segment = segs[si]!;
        const text = segment.text;
        const len = text.length;
        if (len === 0) continue;
        // Fast path: printable ASCII characters are all width 1 with 1:1 graphemes.
        let isPrintableAscii = true;
        for (let i = 0; i < len; i++) {
          const c = text.charCodeAt(i);
          if (c < 0x20 || c >= 0x7f) {
            isPrintableAscii = false;
            break;
          }
        }
        if (isPrintableAscii) {
          const style = segment.style;
          const start = Math.max(0, clipX1 - cx);
          const end = Math.min(len, clipX2 - cx);
          for (let i = start; i < end; i++) {
            const px = cx + i;
            const idx = rowBase + px;
            if (widths[idx] !== 1) this.#clearWideAt(rowBase, px);
            texts[idx] = ASCII_CHARS[text.charCodeAt(i)]!;
            widths[idx] = 1;
            styles[idx] = style;
          }
          cx += len;
          continue;
        }
        const clusters = graphemes(text);
        for (let ci = 0; ci < clusters.length; ci++) {
          const cluster = clusters[ci]!;
          const w = clusterWidth(cluster);
          if (w === 0) continue;
          this.put(cx, ry, cluster, w, segment.style);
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
    const rows = new Array<Row>(this.height);
    const stride = this.width;
    const texts = this.#text;
    const widths = this.#width;
    const styles = this.#style;
    for (let y = 0; y < this.height; y++) {
      const rowBase = y * stride;
      let end = stride;
      while (end > 0) {
        const idx = rowBase + end - 1;
        if (texts[idx] === ' ' && widths[idx] === 1 && styles[idx] === EMPTY_STYLE) end--;
        else break;
      }
      const segments: Segment[] = [];
      let text = '';
      let width = 0;
      let total = 0;
      let style: Style = EMPTY_STYLE;
      for (let x = 0; x < end; x++) {
        const idx = rowBase + x;
        const w = widths[idx]!;
        if (w === 0) continue;
        const cellStyle = styles[idx]!;
        if (cellStyle !== style && text.length > 0) {
          segments.push({ text, width, style });
          total += width;
          text = '';
          width = 0;
        }
        style = cellStyle;
        text += texts[idx]!;
        width += w;
      }
      if (text.length > 0) {
        segments.push({ text, width, style });
        total += width;
      }
      rows[y] = { segments, width: total };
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
