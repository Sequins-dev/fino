import { describe, it } from 'fino:test/test';
import { EMPTY_STYLE, internStyle } from 'fino:tty/style';
import { rowText, textRow } from 'fino:tty/frame';
import { Canvas } from 'internal:tty/canvas';
import { breakPieces, piecesToRow, toPieces, wrapSegments } from 'internal:tty/wrap';

describe('internal:tty/canvas', () => {
  it('clips writes and fills to nested clip rectangles and restores on pop', (t) => {
    const canvas = new Canvas(8, 3);
    const bg = internStyle({ bg: 'blue' });
    const fg = internStyle({ fg: 'green' });

    canvas.clipPush({ x: 2, y: 1, width: 4, height: 1 });
    canvas.fill({ x: 0, y: 0, width: 8, height: 3 }, bg);
    canvas.draw(0, 1, [textRow('abcdefgh', fg)]);
    canvas.clipPop();

    // Outside the popped clip, writes land normally again.
    canvas.put(0, 0, 'X', 1, fg);

    const frame = canvas.toFrame();
    t.equal(frame.width, 8);
    t.equal(frame.height, 3);
    t.equal(rowText(frame.rows[0]!), 'X', 'write after clipPop lands at (0,0)');
    t.equal(rowText(frame.rows[1]!), '  cdef', 'clipped row preserves cells [2..6)');
    t.equal(frame.rows[1]!.segments[0]!.style, EMPTY_STYLE, 'unclipped prefix remains empty style');
    t.equal(frame.rows[1]!.segments[1]!.style, fg, 'clipped text carries foreground style');
    t.equal(frame.rows[2]!.segments.length, 0, 'trailing unstyled spaces trim to empty row');
  });

  it('clears wide graphemes cleanly when overwritten on either cell', (t) => {
    const canvas = new Canvas(6, 2);
    const style = internStyle({ bold: true });

    // Row 0: place wide char at [1,2], then overwrite trailing cell 2.
    canvas.put(1, 0, '日', 2, style);
    canvas.put(2, 0, 'A', 1, style);

    // Row 1: place wide char at [1,2], then overwrite leading cell 1.
    canvas.put(1, 1, '本', 2, style);
    canvas.put(1, 1, 'B', 1, style);

    const frame = canvas.toFrame();
    t.equal(rowText(frame.rows[0]!), '  A', 'overwriting trailing half clears leading half');
    t.equal(rowText(frame.rows[1]!), ' B ', 'overwriting leading half clears trailing half');
  });

  it('rejects wide glyphs whose trailing cell falls outside the clip or bounds', (t) => {
    const canvas = new Canvas(3, 1);
    canvas.put(2, 0, '日', 2, EMPTY_STYLE);
    t.equal(rowText(canvas.toFrame().rows[0]!), '', 'wide char at last column is ignored');

    canvas.clipPush({ x: 0, y: 0, width: 2, height: 1 });
    canvas.put(1, 0, '日', 2, EMPTY_STYLE);
    t.equal(rowText(canvas.toFrame().rows[0]!), '', 'wide char straddling clip edge is ignored');
  });

  it('records hit regions and cursor placement in the compacted frame', (t) => {
    const canvas = new Canvas(10, 2);
    canvas.markHit('btn', { x: 1, y: 0, width: 4, height: 1 }, 2);
    canvas.setCursor({ row: 0, column: 3, shape: 'bar' });
    const frame = canvas.toFrame();
    t.deepEqual(frame.hits, [{ id: 'btn', depth: 2, x: 1, y: 0, width: 4, height: 1 }]);
    t.deepEqual(frame.cursor, { row: 0, column: 3, shape: 'bar' });
  });

  it('SoA fill memoizes style merges over heterogeneous cells and draw mixes ASCII fast path with wide glyphs', (t) => {
    const canvas = new Canvas(8, 2);
    const red = internStyle({ fg: 'red' });
    const blue = internStyle({ fg: 'blue' });
    const bgYellow = internStyle({ bg: 'yellow' });

    canvas.draw(0, 0, [textRow('abcd', red)]);
    canvas.draw(4, 0, [textRow('日本', blue)]);
    canvas.fill({ x: 2, y: 0, width: 4, height: 1 }, bgYellow);

    const frame = canvas.toFrame();
    t.equal(rowText(frame.rows[0]!), 'abcd日本', 'fill preserves underlying ASCII and wide glyphs');
    t.equal(frame.rows[0]!.segments[0]!.style, red, 'unfilled prefix keeps original style');
    t.equal(
      frame.rows[0]!.segments[1]!.style.bg,
      'yellow',
      'filled ASCII region merges bg onto red',
    );
    t.equal(frame.rows[0]!.segments[1]!.style.fg, 'red', 'filled ASCII region preserves fg');
    t.equal(frame.rows[0]!.segments[2]!.style.bg, 'yellow', 'filled wide cell merges bg onto blue');
    t.equal(frame.rows[0]!.segments[2]!.style.fg, 'blue', 'filled wide cell preserves fg');
    t.equal(frame.rows[0]!.segments[3]!.style, blue, 'unfilled suffix keeps original blue style');
  });
});

describe('internal:tty/wrap', () => {
  it('converts styled segments into offset-tracked pieces and compacts back to rows', (t) => {
    const bold = internStyle({ bold: true });
    const red = internStyle({ fg: 'red' });
    const pieces = toPieces(
      [
        { text: 'hi ', width: 3, style: bold },
        { text: '日\n!', width: 3, style: red },
      ],
      10,
    );
    t.equal(pieces.length, 6);
    t.equal(pieces[0]!.offset, 10);
    t.equal(pieces[2]!.space, true);
    t.equal(pieces[3]!.width, 2, 'wide CJK piece has width 2');
    t.equal(pieces[4]!.newline, true);
    t.equal(pieces[4]!.width, 0);

    const row = piecesToRow(pieces.slice(0, 4));
    t.equal(row.width, 5);
    t.equal(row.segments.length, 2, 'adjacent equal-style pieces merge');
    t.equal(row.segments[0]!.text, 'hi ');
    t.equal(row.segments[1]!.text, '日');
  });

  it('wraps at word boundaries, drops leading break spaces, and respects hard newlines', (t) => {
    const rows = wrapSegments(
      [{ text: 'alpha beta gamma\nnext line', width: 26, style: EMPTY_STYLE }],
      10,
      'word',
    );
    t.deepEqual(
      rows.map(rowText),
      ['alpha beta', 'gamma', 'next line'],
      'word wrap breaks cleanly and honors hard newlines',
    );
  });

  it('supports char and none wrap modes and non-positive widths', (t) => {
    const segs = [{ text: 'abcdef', width: 6, style: EMPTY_STYLE }];
    t.deepEqual(wrapSegments(segs, 2, 'char').map(rowText), ['ab', 'cd', 'ef']);
    t.deepEqual(wrapSegments(segs, 2, 'none').map(rowText), ['abcdef']);
    t.deepEqual(wrapSegments(segs, 0, 'word'), [{ segments: [], width: 0 }]);

    const broken = breakPieces(
      toPieces([{ text: 'a b', width: 3, style: EMPTY_STYLE }], 0),
      2,
      'char',
    );
    t.equal(broken.length, 2);
  });
});
