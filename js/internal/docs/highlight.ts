/**
 * internal:docs/highlight — standalone TypeScript syntax highlighter for docs.
 *
 * Uses Fino's OXC-backed TypeScript parser to produce token and comment spans
 * (handling full modules, open class/interface headers, and bare member
 * signatures) and renders HTML with optional identifier cross-link callbacks.
 *
 * @internal
 */
import { escapeHtml } from '../../template.ts';
import { parse as parseTypeScript, type ParseResult } from '../../format/typescript.ts';
import { stringIndexForByteOffset, utf8ByteLength } from './extract.ts';

export interface HighlightSpan {
  start: number;
  end: number;
  kind: string;
  text: string;
}

export interface HighlightOptions {
  /** Optional resolver returning an href for an identifier token. */
  resolveIdentifier?: (name: string) => string | undefined;
}

export const HIGHLIGHT_LANGUAGES = new Set(['ts', 'mts', 'typescript', 'js', 'mjs', 'javascript']);

export const KEYWORD_TOKENS = new Set([
  'abstract',
  'any',
  'as',
  'asserts',
  'async',
  'await',
  'bigint',
  'boolean',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'constructor',
  'continue',
  'debugger',
  'declare',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'function',
  'get',
  'if',
  'implements',
  'import',
  'in',
  'infer',
  'instanceof',
  'interface',
  'keyof',
  'let',
  'module',
  'namespace',
  'never',
  'new',
  'null',
  'number',
  'object',
  'of',
  'private',
  'protected',
  'public',
  'readonly',
  'return',
  'set',
  'static',
  'string',
  'super',
  'switch',
  'symbol',
  'this',
  'throw',
  'true',
  'try',
  'type',
  'typeof',
  'undefined',
  'unique',
  'unknown',
  'var',
  'void',
  'while',
  'with',
  'yield',
]);

export const MDN_SIGNATURE_TYPES: Record<string, string> = {
  AbortController: 'https://developer.mozilla.org/en-US/docs/Web/API/AbortController',
  AbortSignal: 'https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal',
  Array: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array',
  ArrayBuffer:
    'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/ArrayBuffer',
  ArrayBufferView: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide/Typed_arrays',
  AsyncGenerator:
    'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/AsyncGenerator',
  AsyncIterable:
    'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/AsyncIterator',
  AsyncIterator:
    'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/AsyncIterator',
  BigInt: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/BigInt',
  Blob: 'https://developer.mozilla.org/en-US/docs/Web/API/Blob',
  Date: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Date',
  Error: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Error',
  Event: 'https://developer.mozilla.org/en-US/docs/Web/API/Event',
  EventTarget: 'https://developer.mozilla.org/en-US/docs/Web/API/EventTarget',
  File: 'https://developer.mozilla.org/en-US/docs/Web/API/File',
  Float32Array:
    'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Float32Array',
  Headers: 'https://developer.mozilla.org/en-US/docs/Web/API/Headers',
  Iterable: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Iteration_protocols',
  IteratorResult:
    'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Iteration_protocols',
  Map: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Map',
  Partial: 'https://www.typescriptlang.org/docs/handbook/utility-types.html#partialtype',
  Promise:
    'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise',
  Record: 'https://www.typescriptlang.org/docs/handbook/utility-types.html#recordkeys-type',
  Request: 'https://developer.mozilla.org/en-US/docs/Web/API/Request',
  Response: 'https://developer.mozilla.org/en-US/docs/Web/API/Response',
  Set: 'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Set',
  Uint8Array:
    'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Uint8Array',
  URL: 'https://developer.mozilla.org/en-US/docs/Web/API/URL',
  WeakMap:
    'https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/WeakMap',
};

export function shouldHighlightLanguage(lang: string): boolean {
  return HIGHLIGHT_LANGUAGES.has((lang || 'ts').toLowerCase());
}

export function tokenClass(text: string, kind: string): string {
  if (kind === 'jsx' || text.startsWith('"') || text.startsWith("'") || text.startsWith('`'))
    return 'tok-string';
  if (
    kind.includes('bigint') ||
    kind === 'decimal' ||
    kind === 'float' ||
    kind === 'binary' ||
    kind === 'octal' ||
    kind === 'hex'
  )
    return 'tok-number';
  if (kind === '/regexp/') return 'tok-regexp';
  if (KEYWORD_TOKENS.has(kind) || KEYWORD_TOKENS.has(text)) return 'tok-keyword';
  return '';
}

export function parseHighlightSpans(
  source: string,
  original: string,
  startByte: number,
  endByte: number,
  startIndex: number,
): HighlightSpan[] {
  let parsed: ParseResult;
  try {
    parsed = parseTypeScript(source, {
      sourceType: 'ts',
      tokens: true,
    });
  } catch {
    return [];
  }
  const spans = [
    ...parsed.comments.map((comment) => ({
      start: comment.start,
      end: comment.end,
      kind: 'comment',
    })),
    ...parsed.tokens.map((token) => ({
      start: token.start,
      end: token.end,
      kind: token.kind,
    })),
  ];
  return spans
    .filter((span) => span.end > span.start && span.start >= startByte && span.end <= endByte)
    .map((span) => {
      const sourceStart = stringIndexForByteOffset(source, span.start);
      const sourceEnd = stringIndexForByteOffset(source, span.end);
      const start = sourceStart - startIndex;
      const end = sourceEnd - startIndex;
      return {
        start,
        end,
        kind: span.kind,
        text: original.slice(start, end),
      };
    })
    .filter((span) => span.text.length > 0)
    .sort((a, b) => a.start - b.start || b.end - a.end);
}

export function highlightSpans(code: string): HighlightSpan[] {
  const direct = parseHighlightSpans(code, code, 0, utf8ByteLength(code), 0);
  if (direct.length > 0) return direct;
  if (code.trimEnd().endsWith('{')) {
    const completed = `${code}}`;
    const classHeader = parseHighlightSpans(completed, code, 0, utf8ByteLength(code), 0);
    if (classHeader.length > 0) return classHeader;
  }
  const prefix = 'class __Doc { ';
  const wrapped = `${prefix}${code} }`;
  const startByte = utf8ByteLength(prefix);
  return parseHighlightSpans(
    wrapped,
    code,
    startByte,
    startByte + utf8ByteLength(code),
    prefix.length,
  );
}

function renderTokenSpan(text: string, kind: string, options?: HighlightOptions): string {
  if (kind === 'comment') return `<span class="tok-comment">${escapeHtml(text)}</span>`;
  if (kind === 'Identifier' && options?.resolveIdentifier) {
    const href = options.resolveIdentifier(text);
    if (href) return `<a class="tok-type" href="${escapeHtml(href)}">${escapeHtml(text)}</a>`;
  }
  const cls = tokenClass(text, kind);
  return cls ? `<span class="${cls}">${escapeHtml(text)}</span>` : escapeHtml(text);
}

export function renderHighlightedTypeScript(code: string, options?: HighlightOptions): string {
  const spans = highlightSpans(code);
  if (spans.length === 0) return escapeHtml(code);
  let offset = 0;
  let html = '';
  for (const span of spans) {
    if (span.start < offset) continue;
    if (span.start > offset) html += escapeHtml(code.slice(offset, span.start));
    html += renderTokenSpan(span.text, span.kind, options);
    offset = span.end;
  }
  if (offset < code.length) html += escapeHtml(code.slice(offset));
  return html;
}
