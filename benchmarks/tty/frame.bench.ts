/**
 * Benchmarks for fino:tty/frame and internal:tty/canvas.
 *
 * Covers `Frame.toScreen` diffing (0%, 5%, 100% dirty rows at 200x60),
 * `Canvas` construct + `fill` + `draw` + `toFrame`, `stringWidth`/`graphemes`
 * (ASCII vs CJK/emoji), and `parseAnsi`.
 *
 * Run with: ./target/release/fino bench benchmarks/tty/frame.bench.ts
 */
import {
  Frame,
  Row,
  frameToAnsi,
  frameToScreen,
  graphemes,
  parseAnsi,
  rowToAnsi,
  stringWidth,
  textRow,
} from 'fino:tty/frame';
import { Style } from 'fino:tty/style';
import { Canvas } from 'internal:tty/canvas';
import { bench } from 'fino:bench';

const WIDTH = 200;
const HEIGHT = 60;

const BG_STYLE = Style.intern({ bg: { rgb: [18, 22, 30] } });
const HEADER_STYLE = Style.intern({ fg: 'cyan', bold: true });
const BODY_STYLE = Style.intern({ fg: { rgb: [220, 225, 235] } });
const ACCENT_STYLE = Style.intern({ fg: 'yellow', bold: true });

function makeFrame(dirtyRows: Set<number>, tick: number): Frame {
  const rows: Row[] = [];
  for (let y = 0; y < HEIGHT; y++) {
    const marker = dirtyRows.has(y) ? ` [tick=${tick}]` : '';
    rows.push(
      Row.join(
        Row.text(` ${String(y).padStart(2, '0')} | `, HEADER_STYLE),
        Row.text(`service-worker-${y & 7} status=healthy latency=1.24ms${marker}`, BODY_STYLE),
        Row.text('  OK', ACCENT_STYLE),
      ),
    );
  }
  return new Frame({ width: WIDTH, height: HEIGHT, rows, cursor: null, hits: [] });
}

const FRAME_BASE = makeFrame(new Set(), 0);
const FRAME_SAME = makeFrame(new Set(), 0);
const FRAME_5PCT_DIRTY = makeFrame(new Set([1, 20, 45]), 1);
const FRAME_100PCT_DIRTY = makeFrame(new Set(Array.from({ length: HEIGHT }, (_, i) => i)), 2);

const SAMPLE_ROWS = Array.from({ length: 24 }, (_, i) =>
  textRow(`Row ${i}: throughput=42.5k req/s p99=1.8ms status=healthy`, BODY_STYLE),
);
const ANSI_LINE = rowToAnsi(FRAME_BASE.rows[0]!);
const ANSI_DOC = frameToAnsi(FRAME_BASE);

const ASCII_STR = 'GET /api/v1/workspaces/bench/metrics?window=5m HTTP/1.1 200 OK 1.42ms';
const UNICODE_STR = 'ステータス: 正常 🚀 パフォーマンス測定中 — Café naïve 100% ✅';

bench('tty/frame Frame.toScreen diffing (200x60)', (b) => {
  b.measure('frameToScreen 0% dirty (identical)', () => frameToScreen(FRAME_SAME, FRAME_BASE));
  b.measure('frameToScreen 5% dirty (3/60 rows)', () =>
    frameToScreen(FRAME_5PCT_DIRTY, FRAME_BASE),
  );
  b.measure('frameToScreen 100% dirty (60/60 rows)', () =>
    frameToScreen(FRAME_100PCT_DIRTY, FRAME_BASE),
  );
  b.measure('frameToAnsi full 200x60', () => frameToAnsi(FRAME_BASE));
});

bench('tty/frame Canvas paint & compaction', (b) => {
  b.measure('Canvas(200x60) construct + fill + draw 24 rows + toFrame', () => {
    const canvas = new Canvas(WIDTH, HEIGHT);
    canvas.fill({ x: 0, y: 0, width: WIDTH, height: HEIGHT }, BG_STYLE);
    canvas.draw(2, 2, SAMPLE_ROWS);
    return canvas.toFrame();
  });
});

bench('tty/frame text width & ANSI parse', (b) => {
  b.measure('stringWidth ASCII (69 chars)', () => stringWidth(ASCII_STR));
  b.measure('stringWidth CJK + emoji', () => stringWidth(UNICODE_STR));
  b.measure('graphemes ASCII (69 chars)', () => graphemes(ASCII_STR));
  b.measure('graphemes CJK + emoji', () => graphemes(UNICODE_STR));
  b.measure('parseAnsi single styled row', () => parseAnsi(ANSI_LINE));
  b.measure('parseAnsi 60-row frame', () => parseAnsi(ANSI_DOC));
});
