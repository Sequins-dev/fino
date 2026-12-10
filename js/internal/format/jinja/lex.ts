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

const OPERATORS = [
  '**',
  '//',
  '==',
  '!=',
  '<=',
  '>=',
  '+',
  '-',
  '*',
  '/',
  '%',
  '~',
  '<',
  '>',
  '=',
  '(',
  ')',
  '[',
  ']',
  '{',
  '}',
  ',',
  '.',
  ':',
  '|',
];

function computeLineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) if (source.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

function positionOf(lineStarts: readonly number[], index: number): Position {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (lineStarts[mid]! <= index) low = mid;
    else high = mid - 1;
  }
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
  let i = start;
  while (i < end) {
    const c = source[i]!;
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      i++;
      continue;
    }
    const at = positionOf(lineStarts, i);
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < end && /[A-Za-z0-9_]/.test(source[j]!)) j++;
      tokens.push({ kind: 'name', value: source.slice(i, j), at });
      i = j;
      continue;
    }
    if (/[0-9]/.test(c)) {
      const match = /^(?:[0-9][0-9_]*)(\.[0-9][0-9_]*)?(?:[eE][+-]?[0-9]+)?/.exec(
        source.slice(i, end),
      )!;
      const text = match[0];
      const float = text.includes('.') || /[eE]/.test(text);
      tokens.push({ kind: 'number', value: Number(text.replaceAll('_', '')), float, at });
      i += text.length;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      let value = '';
      while (j < end && source[j] !== c) {
        if (source[j] === '\\' && j + 1 < end) {
          const next = source[j + 1]!;
          if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(source.slice(j + 2, j + 6))) {
            value += String.fromCharCode(parseInt(source.slice(j + 2, j + 6), 16));
            j += 6;
            continue;
          }
          value += ESCAPES[next] ?? `\\${next}`;
          j += 2;
          continue;
        }
        value += source[j];
        j++;
      }
      if (j >= end) throw new JinjaError('unterminated string', at.line, at.column);
      tokens.push({ kind: 'string', value, at });
      i = j + 1;
      continue;
    }
    const op = OPERATORS.find((candidate) => source.startsWith(candidate, i));
    if (!op) throw new JinjaError(`unexpected character ${JSON.stringify(c)}`, at.line, at.column);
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
