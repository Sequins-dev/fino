/**
 * internal:format/jinja/lex — splitting a Jinja template into text and tags, and tags into tokens.
 *
 * Whitespace control is applied here, while the text between tags is still
 * known: a `-` on a tag's inner edge strips all whitespace on that side,
 * `lstripBlocks` strips spaces and tabs before a block or comment tag that
 * starts its line (unless the tag opens with `+`), and `trimBlocks` drops
 * the newline right after a block or comment tag.
 *
 * @internal
 */

import { ParseError } from 'fino:parsing/scanner';

const EMPTY_SOURCE = new Uint8Array(0);

/** A template the parser or evaluator refuses, with where it happened. */
export class JinjaError extends ParseError {
  /** 1-based line of the offending tag or expression, or 0 when unknown. */
  declare readonly line: number;
  /** 1-based column, or 0 when unknown. */
  declare readonly column: number;
  constructor(message: string, line = 0, column = 0) {
    super(line > 0 ? `${message} (line ${line}, column ${column})` : message, {
      detail: message,
      format: 'jinja',
      offset: 0,
      line,
      column,
      source: EMPTY_SOURCE,
    });
    this.name = 'JinjaError';
  }
}

/**
 * Any failure while parsing or rendering, as a {@link JinjaError}, so a
 * caller handling untrusted templates catches one error type. A stack
 * overflow from data nested too deeply becomes a nesting error.
 */
export function asJinjaError(error: unknown): JinjaError {
  if (error instanceof JinjaError) return error;
  if (error instanceof RangeError && /call stack/i.test(error.message))
    return new JinjaError('template or data nested too deeply');
  return new JinjaError(error instanceof Error ? error.message : String(error));
}

/** A position in the template source. */
export interface Position {
  readonly line: number;
  readonly column: number;
}

/** An expression token. */
export type Token =
  | { readonly kind: 'name'; readonly value: string; readonly at: Position }
  | { readonly kind: 'string'; readonly value: string; readonly at: Position }
  | {
      readonly kind: 'number';
      readonly value: number;
      readonly float: boolean;
      readonly at: Position;
    }
  | { readonly kind: 'op'; readonly value: string; readonly at: Position };

/** One piece of a template. */
export type Segment =
  | { readonly kind: 'text'; readonly value: string }
  | { readonly kind: 'output'; readonly tokens: readonly Token[]; readonly at: Position }
  | { readonly kind: 'statement'; readonly tokens: readonly Token[]; readonly at: Position };

/** How whitespace around tags is handled. */
export interface LexOptions {
  readonly trimBlocks: boolean;
  readonly lstripBlocks: boolean;
  readonly keepTrailingNewline: boolean;
}

function isIdentStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function isIdentCont(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95;
}

function isHexDigit(c: number): boolean {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function computeLineStarts(source: string): number[] {
  const starts = [0];
  let idx = source.indexOf('\n');
  while (idx !== -1) {
    starts.push(idx + 1);
    idx = source.indexOf('\n', idx + 1);
  }
  return starts;
}

function lineIndexOf(lineStarts: readonly number[], index: number): number {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (lineStarts[mid]! <= index) low = mid;
    else high = mid - 1;
  }
  return low;
}

function positionOf(lineStarts: readonly number[], index: number): Position {
  const low = lineIndexOf(lineStarts, index);
  return { line: low + 1, column: index - lineStarts[low]! + 1 };
}

const ESCAPES: Readonly<Record<string, string>> = {
  n: '\n',
  t: '\t',
  r: '\r',
  '\\': '\\',
  "'": "'",
  '"': '"',
  '0': '\0',
};

/** Tokenize the expression text of one tag, `source.slice(start, end)`. */
export function tokenize(
  source: string,
  start: number,
  end: number,
  lineStarts: readonly number[] = computeLineStarts(source),
): Token[] {
  const tokens: Token[] = [];
  const lineCount = lineStarts.length;
  let lineIdx = lineIndexOf(lineStarts, start);
  let i = start;
  while (i < end) {
    const code = source.charCodeAt(i);
    if (code === 32 || code === 9 || code === 10 || code === 13) {
      i++;
      continue;
    }
    while (lineIdx + 1 < lineCount && lineStarts[lineIdx + 1]! <= i) lineIdx++;
    const at: Position = { line: lineIdx + 1, column: i - lineStarts[lineIdx]! + 1 };
    if (isIdentStart(code)) {
      let j = i + 1;
      while (j < end && isIdentCont(source.charCodeAt(j))) j++;
      tokens.push({ kind: 'name', value: source.slice(i, j), at });
      i = j;
      continue;
    }
    if (code >= 48 && code <= 57) {
      let j = i + 1;
      let hasUnderscore = false;
      let isFloat = false;
      while (j < end) {
        const ch = source.charCodeAt(j);
        if (ch >= 48 && ch <= 57) j++;
        else if (ch === 95) {
          hasUnderscore = true;
          j++;
        } else break;
      }
      if (j + 1 < end && source.charCodeAt(j) === 46) {
        const next = source.charCodeAt(j + 1);
        if (next >= 48 && next <= 57) {
          isFloat = true;
          j += 2;
          while (j < end) {
            const ch = source.charCodeAt(j);
            if (ch >= 48 && ch <= 57) j++;
            else if (ch === 95) {
              hasUnderscore = true;
              j++;
            } else break;
          }
        }
      }
      if (j < end) {
        const e = source.charCodeAt(j);
        if (e === 101 || e === 69) {
          let k = j + 1;
          if (k < end && (source.charCodeAt(k) === 43 || source.charCodeAt(k) === 45)) k++;
          if (k < end && source.charCodeAt(k) >= 48 && source.charCodeAt(k) <= 57) {
            isFloat = true;
            k++;
            while (k < end && source.charCodeAt(k) >= 48 && source.charCodeAt(k) <= 57) k++;
            j = k;
          }
        }
      }
      const raw = source.slice(i, j);
      const value = Number(hasUnderscore ? raw.replaceAll('_', '') : raw);
      tokens.push({ kind: 'number', value, float: isFloat, at });
      i = j;
      continue;
    }
    if (code === 34 || code === 39) {
      let j = i + 1;
      let segStart = j;
      let value = '';
      let hasChunks = false;
      while (j < end) {
        const ch = source.charCodeAt(j);
        if (ch === code) break;
        if (ch === 92 && j + 1 < end) {
          if (j > segStart) {
            value += source.slice(segStart, j);
            hasChunks = true;
          }
          const next = source[j + 1]!;
          if (
            next === 'u' &&
            j + 5 < end &&
            isHexDigit(source.charCodeAt(j + 2)) &&
            isHexDigit(source.charCodeAt(j + 3)) &&
            isHexDigit(source.charCodeAt(j + 4)) &&
            isHexDigit(source.charCodeAt(j + 5))
          ) {
            value += String.fromCharCode(parseInt(source.slice(j + 2, j + 6), 16));
            hasChunks = true;
            j += 6;
            segStart = j;
            continue;
          }
          value += ESCAPES[next] ?? `\\${next}`;
          hasChunks = true;
          j += 2;
          segStart = j;
          continue;
        }
        j++;
      }
      if (j >= end) throw new JinjaError('unterminated string', at.line, at.column);
      const out = hasChunks ? value + source.slice(segStart, j) : source.slice(segStart, j);
      tokens.push({ kind: 'string', value: out, at });
      i = j + 1;
      continue;
    }
    const nextCode = i + 1 < end ? source.charCodeAt(i + 1) : -1;
    let op: string | null = null;
    switch (code) {
      case 42: // '*'
        op = nextCode === 42 ? '**' : '*';
        break;
      case 47: // '/'
        op = nextCode === 47 ? '//' : '/';
        break;
      case 61: // '='
        op = nextCode === 61 ? '==' : '=';
        break;
      case 33: // '!'
        if (nextCode === 61) op = '!=';
        break;
      case 60: // '<'
        op = nextCode === 61 ? '<=' : '<';
        break;
      case 62: // '>'
        op = nextCode === 61 ? '>=' : '>';
        break;
      case 43:
        op = '+';
        break;
      case 45:
        op = '-';
        break;
      case 37:
        op = '%';
        break;
      case 126:
        op = '~';
        break;
      case 40:
        op = '(';
        break;
      case 41:
        op = ')';
        break;
      case 91:
        op = '[';
        break;
      case 93:
        op = ']';
        break;
      case 123:
        op = '{';
        break;
      case 125:
        op = '}';
        break;
      case 44:
        op = ',';
        break;
      case 46:
        op = '.';
        break;
      case 58:
        op = ':';
        break;
      case 124:
        op = '|';
        break;
    }
    if (op === null) {
      throw new JinjaError(
        `unexpected character ${JSON.stringify(source[i]!)}`,
        at.line,
        at.column,
      );
    }
    tokens.push({ kind: 'op', value: op, at });
    i += op.length;
  }
  return tokens;
}

// The end of a tag opened at `from`, skipping over string literals so a
// closing delimiter inside a string does not end it.
function findClose(source: string, from: number, close: string): number {
  let quote: string | null = null;
  for (let i = from; i < source.length; i++) {
    const c = source[i]!;
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (source.startsWith(close, i)) return i;
  }
  return -1;
}

/** Split `source` into segments, applying whitespace control. */
export function segment(source: string, options: LexOptions): Segment[] {
  if (!options.keepTrailingNewline) {
    if (source.endsWith('\r\n')) source = source.slice(0, -2);
    else if (source.endsWith('\n')) source = source.slice(0, -1);
  }
  const lineStarts = computeLineStarts(source);
  const segments: Segment[] = [];
  let text = '';
  let i = 0;
  let stripNextLeading = false;
  let trimNextNewline = false;

  const pushText = (value: string): void => {
    if (stripNextLeading) {
      value = value.replace(/^\s+/, '');
      if (value.length > 0) stripNextLeading = false;
    } else if (trimNextNewline) {
      value = value.replace(/^\r?\n/, '');
    }
    trimNextNewline = false;
    text += value;
  };

  while (i < source.length) {
    const open = source.indexOf('{', i);
    const kind = open < 0 ? null : source[open + 1];
    if (open < 0 || (kind !== '{' && kind !== '%' && kind !== '#')) {
      const until = open < 0 ? source.length : open + 1;
      pushText(source.slice(i, until));
      i = until;
      continue;
    }
    pushText(source.slice(i, open));
    i = open;
    const at = positionOf(lineStarts, open);
    const block = kind !== '{';
    let innerStart = open + 2;
    const marker = source[innerStart];
    if (marker === '-') {
      text = text.replace(/\s+$/, '');
      innerStart++;
    } else if (marker === '+') {
      innerStart++;
    } else if (block && options.lstripBlocks) {
      // Only indentation counts: the tag must start its source line.
      let lineStart = open;
      while (lineStart > 0 && (source[lineStart - 1] === ' ' || source[lineStart - 1] === '\t'))
        lineStart--;
      if (lineStart === 0 || source[lineStart - 1] === '\n') text = text.replace(/[ \t]+$/, '');
    }
    const close = kind === '{' ? '}}' : kind === '%' ? '%}' : '#}';
    const closeAt =
      kind === '#' ? source.indexOf('#}', innerStart) : findClose(source, innerStart, close);
    if (closeAt < 0)
      throw new JinjaError(`unclosed ${source.slice(open, open + 2)} tag`, at.line, at.column);
    let innerEnd = closeAt;
    const stripAfter = source[closeAt - 1] === '-' && closeAt - 1 >= innerStart;
    if (stripAfter) innerEnd--;
    i = closeAt + 2;
    if (text.length > 0) {
      segments.push({ kind: 'text', value: text });
      text = '';
    }
    if (kind === '#') {
      // A comment produces nothing, but its whitespace control still applies.
    } else if (kind === '{') {
      segments.push({
        kind: 'output',
        tokens: tokenize(source, innerStart, innerEnd, lineStarts),
        at,
      });
    } else {
      const tokens = tokenize(source, innerStart, innerEnd, lineStarts);
      if (tokens[0]?.kind === 'name' && tokens[0].value === 'raw' && tokens.length === 1) {
        // Everything up to {% endraw %} is text, untouched.
        const endRaw = /\{%[-+]?\s*endraw\s*[-+]?%\}/g;
        endRaw.lastIndex = i;
        const match = endRaw.exec(source);
        if (!match) throw new JinjaError('unclosed raw block', at.line, at.column);
        let body = source.slice(i, match.index);
        if (stripAfter) body = body.replace(/^\s+/, '');
        else if (options.trimBlocks) body = body.replace(/^\r?\n/, '');
        if (match[0].startsWith('{%-')) body = body.replace(/\s+$/, '');
        if (body.length > 0) segments.push({ kind: 'text', value: body });
        i = match.index + match[0].length;
        stripNextLeading = match[0].endsWith('-%}');
        trimNextNewline = !stripNextLeading && options.trimBlocks;
        continue;
      }
      segments.push({ kind: 'statement', tokens, at });
    }
    stripNextLeading = stripAfter;
    trimNextNewline = !stripAfter && block && options.trimBlocks;
  }
  if (text.length > 0) segments.push({ kind: 'text', value: text });
  return segments;
}
