/**
 * Cell-width measurement for terminal text.
 *
 * Terminals lay text out in cells: most characters occupy one, East Asian
 * wide and fullwidth characters occupy two, and combining marks, zero-width
 * joiners, and variation selectors occupy none. The tables here are the
 * common wcwidth subset — deliberately approximate for emoji ZWJ sequences
 * and regional indicators, where real terminals disagree with each other.
 * The width classes follow [Unicode Standard Annex #11: East Asian
 * Width](https://www.unicode.org/reports/tr11/), while cluster grouping is a
 * terminal-oriented subset of [Unicode Standard Annex #29: Text
 * Segmentation](https://www.unicode.org/reports/tr29/), not a complete
 * implementation of its extended grapheme cluster algorithm.
 *
 * @internal
 */

const ZERO_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0300, 0x036f],
  [0x0483, 0x0489],
  [0x0591, 0x05bd],
  [0x05bf, 0x05bf],
  [0x05c1, 0x05c2],
  [0x05c4, 0x05c5],
  [0x05c7, 0x05c7],
  [0x0610, 0x061a],
  [0x064b, 0x065f],
  [0x0670, 0x0670],
  [0x06d6, 0x06dc],
  [0x06df, 0x06e4],
  [0x06e7, 0x06e8],
  [0x06ea, 0x06ed],
  [0x0711, 0x0711],
  [0x0730, 0x074a],
  [0x07a6, 0x07b0],
  [0x0900, 0x0902],
  [0x093c, 0x093c],
  [0x0941, 0x0948],
  [0x094d, 0x094d],
  [0x0951, 0x0957],
  [0x0962, 0x0963],
  [0x09bc, 0x09bc],
  [0x09c1, 0x09c4],
  [0x09cd, 0x09cd],
  [0x0e31, 0x0e31],
  [0x0e34, 0x0e3a],
  [0x0e47, 0x0e4e],
  [0x0eb1, 0x0eb1],
  [0x0eb4, 0x0ebc],
  [0x0ec8, 0x0ecd],
  [0x135d, 0x135f],
  [0x1712, 0x1714],
  [0x17b4, 0x17b5],
  [0x17b7, 0x17bd],
  [0x17c6, 0x17c6],
  [0x17c9, 0x17d3],
  [0x180b, 0x180d],
  [0x18a9, 0x18a9],
  [0x1ab0, 0x1aff],
  [0x1dc0, 0x1dff],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x2064],
  [0x20d0, 0x20ff],
  [0x2cef, 0x2cf1],
  [0x2d7f, 0x2d7f],
  [0x2de0, 0x2dff],
  [0x302a, 0x302d],
  [0x3099, 0x309a],
  [0xa66f, 0xa672],
  [0xa674, 0xa67d],
  [0xa69e, 0xa69f],
  [0xa8e0, 0xa8f1],
  [0xfb1e, 0xfb1e],
  [0xfe00, 0xfe0f],
  [0xfe20, 0xfe2f],
  [0xfeff, 0xfeff],
  [0x101fd, 0x101fd],
  [0x10a01, 0x10a0f],
  [0x11300, 0x11303],
  [0x1d165, 0x1d169],
  [0x1d16d, 0x1d182],
  [0x1d185, 0x1d18b],
  [0x1d1aa, 0x1d1ad],
  [0xe0100, 0xe01ef],
];

const WIDE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x1100, 0x115f],
  [0x231a, 0x231b],
  [0x2329, 0x232a],
  [0x23e9, 0x23ec],
  [0x23f0, 0x23f0],
  [0x23f3, 0x23f3],
  [0x25fd, 0x25fe],
  [0x2614, 0x2615],
  [0x2648, 0x2653],
  [0x267f, 0x267f],
  [0x2693, 0x2693],
  [0x26a1, 0x26a1],
  [0x26aa, 0x26ab],
  [0x26bd, 0x26be],
  [0x26c4, 0x26c5],
  [0x26ce, 0x26ce],
  [0x26d4, 0x26d4],
  [0x26ea, 0x26ea],
  [0x26f2, 0x26f3],
  [0x26f5, 0x26f5],
  [0x26fa, 0x26fa],
  [0x26fd, 0x26fd],
  [0x2705, 0x2705],
  [0x270a, 0x270b],
  [0x2728, 0x2728],
  [0x274c, 0x274c],
  [0x274e, 0x274e],
  [0x2753, 0x2755],
  [0x2757, 0x2757],
  [0x2795, 0x2797],
  [0x27b0, 0x27b0],
  [0x27bf, 0x27bf],
  [0x2b1b, 0x2b1c],
  [0x2b50, 0x2b50],
  [0x2b55, 0x2b55],
  [0x2e80, 0x2e99],
  [0x2e9b, 0x2ef3],
  [0x2f00, 0x2fd5],
  [0x2ff0, 0x2ffb],
  [0x3000, 0x303e],
  [0x3041, 0x3096],
  [0x309b, 0x30ff],
  [0x3105, 0x312f],
  [0x3131, 0x318e],
  [0x3190, 0x31e3],
  [0x31f0, 0x321e],
  [0x3220, 0x3247],
  [0x3250, 0x4dbf],
  [0x4e00, 0xa48c],
  [0xa490, 0xa4c6],
  [0xa960, 0xa97c],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe52],
  [0xfe54, 0xfe66],
  [0xfe68, 0xfe6b],
  [0xff01, 0xff60],
  [0xffe0, 0xffe6],
  [0x16fe0, 0x16fe4],
  [0x17000, 0x187f7],
  [0x18800, 0x18cd5],
  [0x1b000, 0x1b2fb],
  [0x1f004, 0x1f004],
  [0x1f0cf, 0x1f0cf],
  [0x1f18e, 0x1f18e],
  [0x1f191, 0x1f19a],
  [0x1f200, 0x1f320],
  [0x1f32d, 0x1f335],
  [0x1f337, 0x1f37c],
  [0x1f37e, 0x1f393],
  [0x1f3a0, 0x1f3ca],
  [0x1f3cf, 0x1f3d3],
  [0x1f3e0, 0x1f3f0],
  [0x1f3f4, 0x1f3f4],
  [0x1f3f8, 0x1f43e],
  [0x1f440, 0x1f440],
  [0x1f442, 0x1f4fc],
  [0x1f4ff, 0x1f53d],
  [0x1f54b, 0x1f54e],
  [0x1f550, 0x1f567],
  [0x1f57a, 0x1f57a],
  [0x1f595, 0x1f596],
  [0x1f5a4, 0x1f5a4],
  [0x1f5fb, 0x1f64f],
  [0x1f680, 0x1f6c5],
  [0x1f6cc, 0x1f6cc],
  [0x1f6d0, 0x1f6d2],
  [0x1f6d5, 0x1f6d7],
  [0x1f6dc, 0x1f6df],
  [0x1f6eb, 0x1f6ec],
  [0x1f6f4, 0x1f6fc],
  [0x1f7e0, 0x1f7eb],
  [0x1f7f0, 0x1f7f0],
  [0x1f90c, 0x1f93a],
  [0x1f93c, 0x1f945],
  [0x1f947, 0x1f9ff],
  [0x1fa70, 0x1faff],
  [0x20000, 0x2fffd],
  [0x30000, 0x3fffd],
];

function inRanges(ranges: ReadonlyArray<readonly [number, number]>, cp: number): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [start, end] = ranges[mid]!;
    if (cp < start) hi = mid - 1;
    else if (cp > end) lo = mid + 1;
    else return true;
  }
  return false;
}

/** Cell width of a single code point. */
export function charWidth(cp: number): 0 | 1 | 2 {
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (cp < 0x0300) return 1;
  if (inRanges(ZERO_RANGES, cp)) return 0;
  if (inRanges(WIDE_RANGES, cp)) return 2;
  return 1;
}

// Intl.Segmenter constructs in this V8 build but segfaults on segment(), so
// clustering is approximated by hand: zero-width marks attach to the previous
// cluster, ZWJ joins across, skin-tone modifiers attach, and regional
// indicators pair up.
const ZWJ = 0x200d;

function attaches(cp: number): boolean {
  if (cp >= 0x1f3fb && cp <= 0x1f3ff) return true;
  return cp >= 0x0300 && charWidth(cp) === 0;
}

/** Split text into approximate terminal grapheme clusters. */
export function graphemes(text: string): string[] {
  const len = text.length;
  if (len === 0) return [];
  // Fast path: when all UTF-16 code units are < 0x0300, no surrogates,
  // combining marks, ZWJ, skin-tone modifiers, or regional indicators exist.
  let simple = true;
  for (let i = 0; i < len; i++) {
    if (text.charCodeAt(i) >= 0x0300) {
      simple = false;
      break;
    }
  }
  if (simple) {
    const out = new Array<string>(len);
    for (let i = 0; i < len; i++) out[i] = text[i]!;
    return out;
  }
  const out: string[] = [];
  let cluster = '';
  let joinNext = false;
  let regionalRun = 0;
  for (let i = 0; i < len; ) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const char = step === 1 ? text[i]! : text.slice(i, i + 2);
    i += step;
    const regional = cp >= 0x1f1e6 && cp <= 0x1f1ff;
    if (cluster === '') {
      cluster = char;
      regionalRun = regional ? 1 : 0;
      continue;
    }
    if (joinNext || attaches(cp) || (regional && regionalRun === 1)) {
      cluster += char;
      joinNext = cp === ZWJ;
      if (regional) regionalRun++;
      continue;
    }
    out.push(cluster);
    cluster = char;
    regionalRun = regional ? 1 : 0;
  }
  if (cluster !== '') out.push(cluster);
  return out;
}

const VS16 = 0xfe0f;

/** Cell width of one grapheme cluster. */
export function clusterWidth(cluster: string): 0 | 1 | 2 {
  const len = cluster.length;
  if (len === 1) {
    const c = cluster.charCodeAt(0);
    if (c >= 0x20 && c < 0x7f) return 1;
    return charWidth(c);
  }
  let width: 0 | 1 | 2 = 0;
  for (let i = 0; i < len; ) {
    const cp = cluster.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;
    if (cp === VS16 || (cp >= 0x1f1e6 && cp <= 0x1f1ff)) return 2;
    const w = charWidth(cp);
    if (w === 2) return 2;
    if (w === 1 && width === 0) width = 1;
    if (cp === 0x200d) break;
  }
  return width;
}

/** Total cell width of a string. Faster path when no clusters are involved. */
export function stringWidth(text: string): number {
  const len = text.length;
  let total = 0;
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0x20 && c < 0x7f) {
      total++;
    } else if (c < 0x20 || (c >= 0x7f && c < 0xa0)) {
      // Control character: zero width.
    } else if (c < 0x0300) {
      total++;
    } else {
      total = 0;
      const clusters = graphemes(text);
      for (let j = 0; j < clusters.length; j++) total += clusterWidth(clusters[j]!);
      return total;
    }
  }
  return total;
}
