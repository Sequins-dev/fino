/**
 * internal:database/lexer — dialect-tolerant SQL region scanner.
 *
 * Splits SQL text into executable code and the regions whose contents are
 * opaque to placeholder rewriting: quoted strings, quoted identifiers, line
 * and block comments, and Postgres dollar-quoted bodies. Placeholder rewrites
 * in `fino:database` and `fino:database/sql` scan only `code` regions so a `?`
 * or `{{ }}` inside `'...'` or `-- ...` is never treated as a parameter.
 *
 * The scanner understands the union of SQLite and Postgres lexical rules that
 * matter for placeholders: doubled quotes inside `'...'` and `"..."`,
 * backslash escapes inside Postgres `E'...'` strings, nested `/* *\/` block
 * comments, and `$tag$ ... $tag$` bodies. Unterminated regions extend to the
 * end of the text.
 */

/** Lexical class of one region of SQL text. */
export type SqlRegionKind = 'code' | 'string' | 'identifier' | 'comment' | 'dollar';

/** A contiguous `[start, end)` slice of SQL text with its lexical class. */
export interface SqlRegion {
  /** Lexical class of the slice. */
  kind: SqlRegionKind;
  /** Inclusive start offset. */
  start: number;
  /** Exclusive end offset. */
  end: number;
}

const IDENT_CHAR = /[A-Za-z0-9_$]/;
const DOLLAR_TAG = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/;

function quotedEnd(text: string, start: number, quote: string, backslash: boolean): number {
  for (let index = start + 1; index < text.length; index++) {
    const ch = text[index];
    if (backslash && ch === '\\') {
      index++;
      continue;
    }
    if (ch !== quote) continue;
    if (text[index + 1] === quote) {
      index++;
      continue;
    }
    return index + 1;
  }
  return text.length;
}

function blockCommentEnd(text: string, start: number): number {
  let depth = 1;
  for (let index = start + 2; index < text.length; index++) {
    if (text[index] === '/' && text[index + 1] === '*') {
      depth++;
      index++;
    } else if (text[index] === '*' && text[index + 1] === '/') {
      depth--;
      index++;
      if (depth === 0) return index + 1;
    }
  }
  return text.length;
}

function regionAt(text: string, index: number): { kind: SqlRegionKind; end: number } | null {
  const ch = text[index]!;
  const next = text[index + 1];
  if (ch === "'") {
    const prev = text[index - 1];
    const escaped =
      (prev === 'E' || prev === 'e') && (index < 2 || !IDENT_CHAR.test(text[index - 2]!));
    return { kind: 'string', end: quotedEnd(text, index, "'", escaped) };
  }
  if (ch === '"') return { kind: 'identifier', end: quotedEnd(text, index, '"', false) };
  if (ch === '-' && next === '-') {
    const newline = text.indexOf('\n', index);
    return { kind: 'comment', end: newline === -1 ? text.length : newline };
  }
  if (ch === '/' && next === '*') return { kind: 'comment', end: blockCommentEnd(text, index) };
  if (ch === '$' && (index === 0 || !IDENT_CHAR.test(text[index - 1]!))) {
    const tag = DOLLAR_TAG.exec(text.slice(index, index + 64))?.[0];
    if (!tag) return null;
    const close = text.indexOf(tag, index + tag.length);
    return { kind: 'dollar', end: close === -1 ? text.length : close + tag.length };
  }
  return null;
}

/**
 * Split `text` into ordered, non-overlapping regions covering every offset.
 *
 * Adjacent code characters are merged into one `code` region; each quoted,
 * commented, or dollar-quoted span is its own region including delimiters.
 */
export function sqlRegions(text: string): SqlRegion[] {
  const regions: SqlRegion[] = [];
  let codeStart = 0;
  let index = 0;
  while (index < text.length) {
    const region = regionAt(text, index);
    if (!region) {
      index++;
      continue;
    }
    if (index > codeStart) regions.push({ kind: 'code', start: codeStart, end: index });
    regions.push({ kind: region.kind, start: index, end: region.end });
    index = region.end;
    codeStart = index;
  }
  if (text.length > codeStart) regions.push({ kind: 'code', start: codeStart, end: text.length });
  return regions;
}
