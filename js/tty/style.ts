/**
 * fino:tty/style — terminal text appearance as data.
 *
 * A `Style` is a fully-resolved cell appearance: colors and attributes, with
 * every absent field meaning "terminal default". Styles are plain data, never
 * escape sequences — SGR bytes exist only at the wire edge, produced by
 * `styleToSgr()` as a minimal transition between two styles.
 *
 * Styles are interned: `internStyle()` returns a canonical object per distinct
 * appearance, so equality on interned styles is a pointer compare. The layout
 * and paint pipeline in `fino:tty/tui` relies on this when compacting adjacent
 * cells into styled runs.
 *
 * SGR encoding and decoding implement the color and text-attribute subset of
 * [ECMA-48](https://ecma-international.org/publications-and-standards/standards/ecma-48/)
 * used by modern terminals. Other control functions remain outside this style
 * data model.
 *
 * ```ts
 * import { internStyle, styleToSgr, EMPTY_STYLE } from 'fino:tty/style';
 *
 * const accent = internStyle({ fg: 'cyan', bold: true });
 * const open = styleToSgr(EMPTY_STYLE, accent); // '\x1b[1;36m'
 * const close = styleToSgr(accent, EMPTY_STYLE); // '\x1b[0m'
 * ```
 */

/**
 * The sixteen standard palette colors plus `default`, the terminal's own
 * foreground or background.
 */
export type NamedColor =
  | 'black'
  | 'red'
  | 'green'
  | 'yellow'
  | 'blue'
  | 'magenta'
  | 'cyan'
  | 'white'
  | 'brightBlack'
  | 'brightRed'
  | 'brightGreen'
  | 'brightYellow'
  | 'brightBlue'
  | 'brightMagenta'
  | 'brightCyan'
  | 'brightWhite'
  | 'default';

/**
 * A terminal color: a named palette entry, a 256-color index, or a truecolor
 * triple.
 */
export type Color =
  | NamedColor
  | { readonly ansi256: number }
  | { readonly rgb: readonly [number, number, number] };

/**
 * A fully-resolved cell appearance. Absent fields mean "terminal default";
 * an explicit `false` means the attribute is off (which matters when merging).
 *
 * Plain object literals satisfy `Style` structurally, and static helpers on
 * `Style` (`Style.intern`, `Style.merge`, `Style.equals`, `Style.toSgr`,
 * `Style.applySgr`) provide the object-oriented entry points matching the
 * standalone functions.
 */
export class Style {
  /** Foreground color, or terminal default when omitted. */
  readonly fg?: Color;
  /** Background color, or terminal default when omitted. */
  readonly bg?: Color;
  /** Bold weight attribute. */
  readonly bold?: boolean;
  /** Dim/faint intensity attribute. */
  readonly dim?: boolean;
  /** Italic style attribute. */
  readonly italic?: boolean;
  /** Underline attribute. */
  readonly underline?: boolean;
  /** Reverse-video attribute. */
  readonly inverse?: boolean;
  /** Strikethrough attribute. */
  readonly strike?: boolean;

  /** Construct a style record copying only defined appearance fields. */
  constructor(init: Style = {}) {
    if (init.fg !== undefined) this.fg = init.fg;
    if (init.bg !== undefined) this.bg = init.bg;
    if (init.bold !== undefined) this.bold = init.bold;
    if (init.dim !== undefined) this.dim = init.dim;
    if (init.italic !== undefined) this.italic = init.italic;
    if (init.underline !== undefined) this.underline = init.underline;
    if (init.inverse !== undefined) this.inverse = init.inverse;
    if (init.strike !== undefined) this.strike = init.strike;
  }

  /** The default appearance: every field absent. */
  static readonly empty: Style = Object.freeze({});

  /** Return the canonical interned object for `style`. */
  static intern(style: Style): Style {
    const key = styleKey(style);
    const existing = interned.get(key);
    if (existing) return existing;
    if (interned.size >= INTERN_LIMIT) {
      interned.clear();
      interned.set(styleKey(Style.empty), Style.empty);
    }
    const canonical: { -readonly [K in keyof Style]: Style[K] } = {};
    if (style.fg !== undefined) canonical.fg = style.fg;
    if (style.bg !== undefined) canonical.bg = style.bg;
    for (const attr of ATTRS) if (style[attr]) canonical[attr] = true;
    const frozen = Object.freeze(canonical);
    interned.set(key, frozen);
    return frozen;
  }

  /** Whether two styles describe the same appearance. */
  static equals(a: Style, b: Style): boolean {
    return a === b || styleKey(a) === styleKey(b);
  }

  /** Layer `over` on top of `under`, returning an interned style. */
  static merge(under: Style, over: Style): Style {
    if (over === Style.empty) return Object.isFrozen(under) ? under : Style.intern(under);
    if (under === Style.empty) return Object.isFrozen(over) ? over : Style.intern(over);
    const merged: { -readonly [K in keyof Style]: Style[K] } = {};
    const fg = over.fg ?? under.fg;
    const bg = over.bg ?? under.bg;
    if (fg !== undefined) merged.fg = fg;
    if (bg !== undefined) merged.bg = bg;
    for (const attr of ATTRS) {
      const value = over[attr] ?? under[attr];
      if (value) merged[attr] = true;
    }
    return Style.intern(merged);
  }

  /** Minimal SGR sequence transitioning from `from` to `to`. */
  static toSgr(from: Style, to: Style): string {
    if (from === to) return '';
    const cacheable = Object.isFrozen(from) && Object.isFrozen(to);
    let inner: WeakMap<Style, string> | undefined;
    if (cacheable) {
      inner = sgrCache.get(from);
      if (inner !== undefined) {
        const hit = inner.get(to);
        if (hit !== undefined) return hit;
      }
    }
    let result: string;
    if (Style.equals(from, to)) {
      result = '';
    } else if (!anySet(to)) {
      result = '\x1b[0m';
    } else {
      const codes: number[] = [];
      if ((from.bold && !to.bold) || (from.dim && !to.dim)) {
        codes.push(22);
        if (to.bold) codes.push(1);
        if (to.dim) codes.push(2);
      } else {
        if (to.bold && !from.bold) codes.push(1);
        if (to.dim && !from.dim) codes.push(2);
      }
      if (to.italic && !from.italic) codes.push(3);
      else if (from.italic && !to.italic) codes.push(23);
      if (to.underline && !from.underline) codes.push(4);
      else if (from.underline && !to.underline) codes.push(24);
      if (to.inverse && !from.inverse) codes.push(7);
      else if (from.inverse && !to.inverse) codes.push(27);
      if (to.strike && !from.strike) codes.push(9);
      else if (from.strike && !to.strike) codes.push(29);
      if (!colorEquals(from.fg, to.fg)) codes.push(...colorCodes(to.fg ?? 'default', false));
      if (!colorEquals(from.bg, to.bg)) codes.push(...colorCodes(to.bg ?? 'default', true));
      result = codes.length === 0 ? '' : `\x1b[${codes.join(';')}m`;
    }
    if (cacheable) {
      if (inner === undefined) {
        inner = new WeakMap<Style, string>();
        sgrCache.set(from, inner);
      }
      inner.set(to, result);
    }
    return result;
  }

  /** Apply one SGR parameter list to `style`, returning the interned result. */
  static applySgr(style: Style, params: readonly number[]): Style {
    const next: { -readonly [K in keyof Style]: Style[K] } = { ...style };
    for (let i = 0; i < params.length; i++) {
      const p = params[i]!;
      if (p === 0) {
        for (const key of Object.keys(next) as Array<keyof Style>) delete next[key];
      } else if (p === 1) next.bold = true;
      else if (p === 2) next.dim = true;
      else if (p === 3) next.italic = true;
      else if (p === 4) next.underline = true;
      else if (p === 7) next.inverse = true;
      else if (p === 9) next.strike = true;
      else if (p === 22) {
        delete next.bold;
        delete next.dim;
      } else if (p === 23) delete next.italic;
      else if (p === 24) delete next.underline;
      else if (p === 27) delete next.inverse;
      else if (p === 29) delete next.strike;
      else if ((p >= 30 && p <= 37) || (p >= 90 && p <= 97)) next.fg = FG_NAMES.get(p);
      else if (p === 39) delete next.fg;
      else if ((p >= 40 && p <= 47) || (p >= 100 && p <= 107)) next.bg = FG_NAMES.get(p - 10);
      else if (p === 49) delete next.bg;
      else if (p === 38 || p === 48) {
        const target: 'fg' | 'bg' = p === 38 ? 'fg' : 'bg';
        const mode = params[i + 1];
        if (mode === 5 && params.length > i + 2) {
          next[target] = { ansi256: params[i + 2]! };
          i += 2;
        } else if (mode === 2 && params.length > i + 4) {
          next[target] = { rgb: [params[i + 2]!, params[i + 3]!, params[i + 4]!] };
          i += 4;
        } else {
          break;
        }
      }
    }
    return Style.intern(next);
  }
}

const ATTRS = ['bold', 'dim', 'italic', 'underline', 'inverse', 'strike'] as const;

function colorKey(color: Color | undefined): string {
  if (color === undefined) return '';
  if (typeof color === 'string') return color;
  if ('ansi256' in color) return `i${color.ansi256}`;
  return `r${color.rgb[0]},${color.rgb[1]},${color.rgb[2]}`;
}

function styleKey(style: Style): string {
  let key = colorKey(style.fg) + '/' + colorKey(style.bg);
  for (const attr of ATTRS) key += style[attr] ? '1' : '0';
  return key;
}

const interned = new Map<string, Style>();
const INTERN_LIMIT = 4096;
const sgrCache = new WeakMap<Style, WeakMap<Style, string>>();

/** The default appearance: every field absent. */
export const EMPTY_STYLE: Style = Style.empty;
interned.set(styleKey(EMPTY_STYLE), EMPTY_STYLE);

/**
 * Return the canonical object for a style, so that two styles describing the
 * same appearance are `===`. Attributes set to `false` normalize to absent.
 *
 * The intern table is bounded; a program generating unbounded distinct styles
 * (say, per-pixel truecolor) resets it rather than growing without limit,
 * which only costs the pointer-equality fast path, never correctness.
 */
export function internStyle(style: Style): Style {
  return Style.intern(style);
}

/** Whether two styles describe the same appearance. */
export function styleEquals(a: Style, b: Style): boolean {
  return Style.equals(a, b);
}

/** Whether two colors are the same. */
export function colorEquals(a: Color | undefined, b: Color | undefined): boolean {
  return a === b || colorKey(a) === colorKey(b);
}

/**
 * Layer `over` on top of `under`: absent fields inherit, explicit `false`
 * turns an attribute off, and a set color replaces. Returns an interned style.
 */
export function mergeStyle(under: Style, over: Style): Style {
  return Style.merge(under, over);
}

const FG_CODES: Record<NamedColor, number> = {
  black: 30,
  red: 31,
  green: 32,
  yellow: 33,
  blue: 34,
  magenta: 35,
  cyan: 36,
  white: 37,
  brightBlack: 90,
  brightRed: 91,
  brightGreen: 92,
  brightYellow: 93,
  brightBlue: 94,
  brightMagenta: 95,
  brightCyan: 96,
  brightWhite: 97,
  default: 39,
};

function colorCodes(color: Color, background: boolean): number[] {
  const offset = background ? 10 : 0;
  if (typeof color === 'string') return [FG_CODES[color] + offset];
  if ('ansi256' in color) return [38 + offset, 5, color.ansi256];
  return [38 + offset, 2, color.rgb[0], color.rgb[1], color.rgb[2]];
}

function anySet(style: Style): boolean {
  if (style.fg !== undefined || style.bg !== undefined) return true;
  for (const attr of ATTRS) if (style[attr]) return true;
  return false;
}

/**
 * The minimal SGR sequence that changes a cell painted in `from` to paint in
 * `to`. Returns `''` when the styles are equal. Transitioning to the default
 * appearance emits a bare reset.
 */
export function styleToSgr(from: Style, to: Style): string {
  return Style.toSgr(from, to);
}

/**
 * Whether a `COLORTERM` value declares 24-bit RGB support.
 *
 * Keeping detection pure lets callers pass an injected environment value and
 * reuse the same policy without coupling rendering code to process state.
 *
 * ```ts
 * import { supportsTruecolor } from 'fino:tty/style';
 *
 * supportsTruecolor('truecolor'); // true
 * supportsTruecolor(undefined); // false
 * ```
 */
export function supportsTruecolor(colorterm: string | undefined): boolean {
  return colorterm === 'truecolor' || colorterm === '24bit';
}

const CUBE_STEPS = [0, 95, 135, 175, 215, 255];

function nearestCubeStep(value: number): number {
  let closest = 0;
  let closestDistance = Infinity;
  for (let i = 0; i < CUBE_STEPS.length; i++) {
    const distance = Math.abs(CUBE_STEPS[i]! - value);
    if (distance < closestDistance) {
      closest = i;
      closestDistance = distance;
    }
  }
  return closest;
}

/**
 * Return the nearest xterm 256-color palette index for an RGB color.
 *
 * Both the 6×6×6 color cube and grayscale ramp are considered. Centralizing
 * this fallback avoids each color-producing component implementing its own
 * approximation.
 *
 * ```ts
 * import { nearestAnsi256 } from 'fino:tty/style';
 *
 * nearestAnsi256(255, 0, 0); // 196
 * nearestAnsi256(128, 128, 128); // 244
 * ```
 */
export function nearestAnsi256(r: number, g: number, b: number): number {
  const red = nearestCubeStep(r);
  const green = nearestCubeStep(g);
  const blue = nearestCubeStep(b);
  const cubeRed = CUBE_STEPS[red]!;
  const cubeGreen = CUBE_STEPS[green]!;
  const cubeBlue = CUBE_STEPS[blue]!;
  const cubeDistance = (r - cubeRed) ** 2 + (g - cubeGreen) ** 2 + (b - cubeBlue) ** 2;
  const cubeIndex = 16 + 36 * red + 6 * green + blue;

  const gray = Math.round((r + g + b) / 3);
  const grayIndex = Math.max(0, Math.min(23, Math.round((gray - 8) / 10)));
  const grayValue = 8 + grayIndex * 10;
  const grayDistance = (r - grayValue) ** 2 + (g - grayValue) ** 2 + (b - grayValue) ** 2;

  return grayDistance < cubeDistance ? 232 + grayIndex : cubeIndex;
}

const FG_NAMES = new Map<number, NamedColor>(
  (Object.entries(FG_CODES) as Array<[NamedColor, number]>).map(([name, code]) => [code, name]),
);

/**
 * Apply one SGR parameter list (the numbers of a `CSI ... m` sequence) to a
 * style, returning the interned result. Unknown parameters are ignored.
 */
export function applySgr(style: Style, params: readonly number[]): Style {
  return Style.applySgr(style, params);
}
