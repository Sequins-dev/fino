/**
 * Benchmarks for fino:tty/style
 *
 * Covers `Style.of`, `internStyle`, `mergeStyle`, `styleToSgr` transitions,
 * `nearestAnsi256`, and `applySgr`.
 *
 * Run with: ./target/release/fino bench benchmarks/tty/style.bench.ts
 */
import {
  EMPTY_STYLE,
  Style,
  applySgr,
  internStyle,
  mergeStyle,
  nearestAnsi256,
  styleEquals,
  styleToSgr,
} from 'fino:tty/style';
import { bench } from 'fino:bench';

const BG = Style.intern({ bg: { rgb: [24, 28, 38] } });
const FG_BOLD = Style.intern({ fg: { rgb: [120, 210, 255] }, bold: true });
const FG_DIM = Style.intern({ fg: 'brightBlack', dim: true, italic: true });
const COMBINED = mergeStyle(BG, FG_BOLD);

const SGR_PARAMS = [1, 3, 38, 2, 120, 210, 255, 48, 2, 24, 28, 38];

bench('tty/style', (b) => {
  b.measure(
    'new Style (truecolor + attrs)',
    () => new Style({ fg: { rgb: [120, 210, 255] }, bg: { rgb: [24, 28, 38] }, bold: true }),
  );
  b.measure('internStyle (cache hit)', () => internStyle(COMBINED));
  b.measure('mergeStyle (bg + fg/bold)', () => mergeStyle(BG, FG_BOLD));
  b.measure('styleEquals', () => styleEquals(COMBINED, FG_BOLD));
  b.measure('styleToSgr (empty -> truecolor bold)', () => styleToSgr(EMPTY_STYLE, COMBINED));
  b.measure('styleToSgr (truecolor bold -> dim italic)', () => styleToSgr(COMBINED, FG_DIM));
  b.measure('styleToSgr (no-op identical)', () => styleToSgr(COMBINED, COMBINED));
  b.measure('nearestAnsi256(120, 210, 255)', () => nearestAnsi256(120, 210, 255));
  b.measure('applySgr (truecolor fg + bg + bold + italic)', () =>
    applySgr(EMPTY_STYLE, SGR_PARAMS),
  );
});
