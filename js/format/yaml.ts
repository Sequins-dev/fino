/**
 * fino:format/yaml - YAML 1.2 core schema parser and serializer.
 *
 * YAML is a human-oriented data serialization format often used for
 * configuration, manifests, and multi-document files. This module implements
 * the YAML 1.2 core schema with a security-first surface: it resolves core
 * scalar types, expands anchors and aliases within configured limits, and never
 * constructs arbitrary application objects from tags.
 *
 * YAML 1.2.2 conformance matrix:
 *
 * | Area | Status |
 * | --- | --- |
 * | Block mappings/sequences | Supported for indentation-driven collections. |
 * | Flow collections | Supported for `[]` sequences and `{}` mappings. |
 * | Scalar styles | Plain, single-quoted, double-quoted, literal `|`, and folded `>` scalars are supported. |
 * | Core scalar resolution | YAML 1.2 core `null`, booleans, integers, floats, and strings are resolved; YAML 1.1 words such as `yes`, `on`, and `Off` stay strings. |
 * | Anchors and aliases | Supported within one document under an expansion budget; undefined, recursive, and cross-document aliases are rejected. |
 * | Explicit core tags | `!!str`, `!!int`, `!!float`, `!!bool`, `!!null`, `!!seq`, `!!map`, `!!binary`, and `!!timestamp` are supported. |
 * | Merge keys | `<<: *anchor` and `<<: [*a, *b]` are absorbed into the enclosing mapping. |
 * | Complex keys | `? key` is supported; mappings with non-string keys return `Map<unknown, YamlValue>`. |
 * | Comments and markers | Comments, `---`, `...`, and `parseAll()` multi-document streams are supported; comments and markers are not re-emitted. |
 * | Stringify normalization | Output preserves the value graph but normalizes comments, source anchor names, document markers, and merge syntax. |
 * | Security limits | Alias expansion is bounded by an estimated-size budget, and arbitrary object construction is never performed. |
 * | Intentional limits | `%YAML`/`%TAG` directives, custom tags, local tags, and application object construction are rejected. |
 *
 * This parser targets Fino's core-schema configuration use cases, not complete
 * YAML processor parity.
 *
 * YAML directives (`%YAML`, `%TAG`) are outside the release baseline and are
 * rejected.
 *
 * **Permanently excluded** (security baseline - never executes code):
 *   - Arbitrary type construction (!!ruby/object, etc.)
 *   - Custom user-defined tags
 *   - Local tags (!foo) - use !! core tags only
 *
 * **Note on merge keys**: merge pairs (<<) are absorbed at parse time into the
 * enclosing mapping. stringify does not re-emit them. The round-trip invariant
 * `deepEqual(parse(stringify(parse(x))), parse(x))` holds; text-exact
 * round-trip does not for documents with merge keys, comments, document
 * markers, or source anchor names.
 *
 * ```ts no_run
 * import { parse, stringify, parseAll } from 'fino:format/yaml';
 *
 * const cfg = parse('server:\n  port: 8080\nhosts:\n  - a\n  - b\n');
 * const text = stringify({ x: 1, y: [2, 3] });
 * const docs = parseAll('---\na: 1\n---\nb: 2\n');
 * ```
 *
 * Useful references:
 *   - YAML 1.2.2 specification: https://yaml.org/spec/1.2.2/
 *   - YAML core schema: https://yaml.org/spec/1.2.2/#103-core-schema
 */
import { decodeBase64, encodeBase64 } from 'fino:bytes';
import { ParseError, parseErrorAt } from 'fino:parsing/scanner';
import { decodeUtf8 } from 'internal:encoding';
// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const MAX_ALIAS_EXPANSION = 1e6;
const MAX_DEPTH = 1000;
const MAX_ALIAS_DEPTH = 100;
const CORE_TAGS = new Set([
  'str',
  'int',
  'float',
  'bool',
  'null',
  'seq',
  'map',
  'binary',
  'timestamp',
]);
// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
/**
 * Error thrown when YAML input is malformed or violates configured limits.
 *
 * The error extends `ParseError` and carries YAML format metadata plus line,
 * column, and offset information. Columns count characters; `offset` is a
 * byte offset into the UTF-8 source, and `render()` prints the offending
 * source line with a caret. Messages read `yaml: <detail> at line L, column C`.
 * Duplicate keys, unsupported tags, undefined aliases, nesting and alias
 * expansion limits, and syntax errors are reported through this type.
 *
 * ```ts no_run
 * import { YamlParseError, parse } from 'fino:format/yaml';
 *
 * try {
 *   parse('a: 1\na: 2\n');
 * } catch (error) {
 *   if (error instanceof YamlParseError) console.error(error.render());
 * }
 * ```
 */
export class YamlParseError extends ParseError {
  /**
   * Error name, always `'YamlParseError'`.
   *
   * Useful for distinguishing YAML failures from other `ParseError` subclasses
   * in logs or serialized error reports where `instanceof` is unavailable.
   */
  name = 'YamlParseError';
}
/**
 * Value types produced by the YAML core schema parser and accepted by stringify.
 *
 * Core tags resolve to JavaScript primitives, `Uint8Array` for `!!binary`,
 * `Date` for `!!timestamp`, arrays for sequences, plain objects for mappings
 * with string keys, and `Map` for mappings with complex keys.
 *
 * ```ts no_run
 * import { parse, stringify, type YamlValue } from 'fino:format/yaml';
 *
 * const value: YamlValue = parse('enabled: true\ncount: 3\n');
 * stringify(value);
 * ```
 */
export type YamlValue =
  | null
  | boolean
  | number
  | string
  | Uint8Array
  | Date
  | YamlValue[]
  | YamlMapping
  | Map<unknown, YamlValue>;
/**
 * Plain-object YAML mapping with string keys.
 *
 * Mappings with non-string keys are returned as `Map<unknown, YamlValue>`
 * instead, because JavaScript object keys cannot preserve arbitrary YAML key
 * values.
 *
 * ```ts no_run
 * import { parse, type YamlMapping } from 'fino:format/yaml';
 *
 * const mapping = parse('server:\n  port: 8080\n') as YamlMapping;
 * (mapping.server as YamlMapping).port;
 * ```
 */
export type YamlMapping = {
  /**
   * Entry keyed by the mapping key's string form.
   *
   * The parser produces this object shape only when every key in the mapping
   * is a plain string; a mapping with any non-string key is returned as
   * `Map<unknown, YamlValue>` instead.
   */
  [k: string]: YamlValue;
};
/**
 * Options controlling YAML parsing limits and duplicate-key behavior.
 *
 * Defaults reject duplicate keys and cap total alias expansion at 1,000,000
 * estimated characters.
 *
 * ```ts no_run
 * import { parse, type YamlParseOptions } from 'fino:format/yaml';
 *
 * const options: YamlParseOptions = { maxAliasExpansion: 10_000 };
 * parse('a: 1\n', options);
 * ```
 */
export interface YamlParseOptions {
  /**
   * Permit later duplicate keys to replace earlier values. Defaults to `false`.
   *
   * When disabled, duplicate keys throw `YamlParseError`. For complex keys,
   * duplicate detection uses a JSON string form and is best-effort.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/yaml';
   *
   * parse('a: 1\na: 2\n', { allowDuplicateKeys: true });
   * ```
   */
  allowDuplicateKeys?: boolean;
  /**
   * Maximum estimated expanded character count from aliases.
   *
   * Defaults to `1_000_000`. Lower values can reject hostile or accidental
   * alias amplification earlier for untrusted inputs.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/yaml';
   *
   * parse('a: &a hello\nb: *a\n', { maxAliasExpansion: 100 });
   * ```
   */
  maxAliasExpansion?: number;
  /**
   * Maximum nesting depth of collections. Defaults to `1000`.
   *
   * Deeper input throws `YamlParseError` instead of exhausting the stack, so
   * untrusted documents such as `[[[[...]]]]` fail with a positioned error.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/yaml';
   *
   * parse('a: [[1]]\n', { maxDepth: 8 });
   * ```
   */
  maxDepth?: number;
  /**
   * Reserved cap on nested alias expansion depth. Defaults to `100`.
   *
   * The current parser resolves an alias against a node that is already fully
   * constructed (an anchor is only bound once its value is complete, which is
   * also why self-referential aliases fail as undefined), so depth cannot grow
   * during resolution and this option is not separately enforced. Alias
   * amplification attacks are instead caught by the `maxAliasExpansion`
   * budget. The option is accepted so configurations remain valid if a future
   * parser needs an explicit depth check.
   */
  maxAliasDepth?: number;
}
/**
 * Options controlling YAML serialization style.
 *
 * Stringification emits a readable block style for objects and arrays and does
 * not preserve source comments, anchor names, or merge keys from parsed
 * input.
 *
 * ```ts no_run
 * import { stringify, type YamlStringifyOptions } from 'fino:format/yaml';
 *
 * const options: YamlStringifyOptions = { indent: 4 };
 * stringify({ server: { port: 8080 } }, options);
 * ```
 */
export interface YamlStringifyOptions {
  /**
   * Spaces per nesting level. Defaults to `2`.
   *
   * Values are used directly by the formatter; choose a positive integer for
   * conventional YAML output.
   *
   * ```ts no_run
   * import { stringify } from 'fino:format/yaml';
   *
   * stringify({ a: { b: 1 } }, { indent: 4 });
   * ```
   */
  indent?: number;
  /**
   * Reserved preferred scalar wrapping width.
   *
   * The current formatter never wraps scalars: long strings stay on one line
   * (quoted when required), and short all-scalar sequences are inlined using a
   * fixed internal width. This option is accepted but has no effect on output
   * today; it exists so configurations remain valid if wrapping is added.
   */
  lineWidth?: number;
}
// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
/**
 * Parse one YAML document, returning the first document from a stream.
 *
 * String input is parsed directly; byte input is decoded as UTF-8. If the input
 * contains no document content, the function returns `null`. For multi-document
 * streams, use `parseAll()` to keep every document.
 *
 * Throws `YamlParseError` when the input is malformed, uses an unsupported
 * feature (directives, custom or local tags), repeats a key without
 * `allowDuplicateKeys`, or exceeds the alias expansion budget.
 *
 * ```ts no_run
 * import { parse, type YamlMapping } from 'fino:format/yaml';
 *
 * const config = parse(`
 * server:
 *   host: 0.0.0.0
 *   port: 8080
 * features:
 *   - metrics
 *   - tracing
 * `) as YamlMapping;
 *
 * const server = config.server as YamlMapping;
 * server.port;    // 8080 (number, resolved by the core schema)
 * config.features; // ['metrics', 'tracing']
 * ```
 */
export function parse(input: string | Uint8Array, options: YamlParseOptions = {}): YamlValue {
  const src = typeof input === 'string' ? input : decodeUtf8(input, true, true);
  const docs = parseDocuments(src, options);
  return docs[0] ?? null;
}
/**
 * Parse all YAML documents from a multi-document stream.
 *
 * Document markers (`---` and `...`) are consumed between documents. Anchors
 * are scoped per document and cleared before parsing the next document, so an
 * alias in one document cannot reference an anchor from a previous one. Empty
 * input returns an empty array.
 *
 * Throws `YamlParseError` under the same conditions as `parse()`; a syntax
 * error anywhere in the stream fails the whole call.
 *
 * ```ts no_run
 * import { parseAll } from 'fino:format/yaml';
 *
 * const docs = parseAll('---\na: 1\n---\nb: 2\n');
 * docs.length; // 2
 * ```
 */
export function parseAll(input: string | Uint8Array, options: YamlParseOptions = {}): YamlValue[] {
  const src = typeof input === 'string' ? input : decodeUtf8(input, true, true);
  return parseDocuments(src, options);
}
// YAML treats CRLF, CR, and LF alike as line breaks and folds them to LF in
// content, so the grammar only ever looks for `\n`: text containing CR is
// parsed in a normalized copy. Scanning every input for CR up front would cost
// as much as failing early on a large document, so CRLF files are recognized
// by their first line and anything else is parsed as-is, falling back to the
// normalized copy only when a CR turns out to precede the outcome.
function parseDocuments(src: string, options: YamlParseOptions): YamlValue[] {
  const nl = src.indexOf('\n');
  if (nl > 0 && src.charCodeAt(nl - 1) === 0x0d)
    return new YamlParser(src, options, true).parseAll();
  try {
    const docs = new YamlParser(src, options, false).parseAll();
    if (!src.includes('\r')) return docs;
  } catch (error) {
    // A YamlParseError already proved no CR precedes its position.
    if (error !== SAW_CR && (error instanceof YamlParseError || !src.includes('\r'))) throw error;
  }
  return new YamlParser(src, options, true).parseAll();
}
// Thrown inside the parser, and caught by parseDocuments, when an error is
// raised in un-normalized text after a CR.
const SAW_CR = Symbol('yaml.cr');
/**
 * Serialize a YAML-compatible value.
 *
 * Serialization emits YAML core-schema values from JavaScript primitives,
 * arrays, plain mappings, `Map`, `Uint8Array` (as `!!binary`), and `Date` (as
 * `!!timestamp`). It does not re-emit comments, merge keys, document markers,
 * or anchor names from parsed input; however, an object referenced more than
 * once in the value graph is emitted once with a generated anchor (`&a1`) and
 * aliased (`*a1`) at later occurrences, so shared identity survives a
 * round-trip. Strings that would otherwise resolve as another scalar type, or
 * that start with an indicator character or contain newlines, are
 * single-quoted.
 *
 * ```ts no_run
 * import { stringify } from 'fino:format/yaml';
 *
 * stringify({
 *   server: { host: '0.0.0.0', port: 8080 },
 *   hosts: ['a', 'b'],
 * });
 * // server:
 * //   host: 0.0.0.0
 * //   port: 8080
 * // hosts: [a, b]
 * ```
 */
export function stringify(value: YamlValue, options: YamlStringifyOptions = {}): string {
  const indent = options.indent ?? 2;
  return new YamlStringifier(indent).stringify(value);
}
// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------
// The parser runs a hand-written cursor over the string: YAML tokens are short,
// and inline character tests beat table-driven bulk skipping here. Line and
// column are not tracked while parsing; `parseErrorAt` derives them, the UTF-8
// byte offset, and the rendered source line only when an error is raised.
class YamlParser {
  #src: string;
  #pos: number = 0;
  // The caller's text when line breaks were normalized, for diagnostics.
  #raw: string | undefined;
  #depth = 0;
  #maxDepth: number;
  #opts: YamlParseOptions;
  #anchors: Map<string, YamlValue> = new Map();
  #anchorSize: Map<string, number> = new Map();
  #expandedChars: number = 0;
  constructor(src: string, opts: YamlParseOptions, normalize: boolean) {
    if (normalize) {
      this.#raw = src;
      src = src.replace(/\r\n?/g, '\n');
    }
    this.#src = src;
    this.#opts = opts;
    this.#maxDepth = opts.maxDepth ?? MAX_DEPTH;
  }
  parseAll(): YamlValue[] {
    const docs: YamlValue[] = [];
    this.#skipDocumentMarkers();
    while (this.#pos < this.#src.length) {
      const doc = this.#parseDocument();
      docs.push(doc);
      this.#anchors.clear();
      this.#anchorSize.clear();
      this.#expandedChars = 0;
      this.#skipDocumentMarkers();
    }
    return docs;
  }
  #err(msg: string): never {
    const src = this.#src;
    const raw = this.#raw;
    if (raw === undefined) {
      const lineEnd = src.indexOf('\n', this.#pos);
      if (src.lastIndexOf('\r', lineEnd === -1 ? src.length : lineEnd) !== -1) throw SAW_CR;
      throw parseErrorAt(src, this.#pos, msg, { format: 'yaml' }, YamlParseError);
    }
    // Map the normalized offset back onto the caller's text (only CRLF
    // changed length).
    let at = 0;
    for (let i = 0; i < this.#pos; i++, at++) {
      if (raw.charCodeAt(at) === 0x0d && raw.charCodeAt(at + 1) === 0x0a) at++;
    }
    throw parseErrorAt(raw, at, msg, { format: 'yaml' }, YamlParseError);
  }
  #currentCol(): number {
    let i = this.#pos;
    while (i > 0 && this.#src[i - 1] !== '\n') i--;
    return this.#pos - i;
  }
  #peek(n = 0): string {
    return this.#src[this.#pos + n] ?? '';
  }
  #eat(): string {
    const ch = this.#src[this.#pos]!;
    this.#pos++;
    return ch;
  }
  #atEnd(): boolean {
    return this.#pos >= this.#src.length;
  }
  #skipSpaces(): void {
    while (
      this.#pos < this.#src.length &&
      (this.#src[this.#pos] === ' ' || this.#src[this.#pos] === '	')
    ) {
      this.#pos++;
    }
  }
  #skipLine(): void {
    const nl = this.#src.indexOf('\n', this.#pos);
    this.#pos = nl === -1 ? this.#src.length : nl + 1;
  }
  #skipComment(): void {
    if (this.#src[this.#pos] === '#') this.#skipLine();
  }
  #skipWsAndComments(): void {
    while (this.#pos < this.#src.length) {
      const ch = this.#src[this.#pos]!;
      if (ch === ' ' || ch === '	') {
        this.#pos++;
        continue;
      }
      if (ch === '\n') {
        this.#pos++;
        continue;
      }
      if (ch === '\r' && this.#src[this.#pos + 1] === '\n') {
        this.#pos += 2;
        continue;
      }
      if (ch === '#') {
        this.#skipLine();
        continue;
      }
      break;
    }
  }
  #lineIndent(): number {
    let i = this.#pos;
    while (i > 0 && this.#src[i - 1] !== '\n') i--;
    let col = 0;
    while (i + col < this.#src.length && this.#src[i + col] === ' ') col++;
    return col;
  }
  #skipDocumentMarkers(): void {
    this.#skipWsAndComments();
    while (this.#pos < this.#src.length) {
      if (this.#src[this.#pos] === '%') {
        this.#err('YAML directives are not supported');
      }
      if (
        this.#src.startsWith('---', this.#pos) &&
        (this.#src[this.#pos + 3] === '\n' ||
          this.#src[this.#pos + 3] === ' ' ||
          !this.#src[this.#pos + 3])
      ) {
        this.#pos += 3;
        this.#skipLine();
        this.#skipWsAndComments();
        continue;
      }
      if (
        this.#src.startsWith('...', this.#pos) &&
        (this.#src[this.#pos + 3] === '\n' ||
          this.#src[this.#pos + 3] === ' ' ||
          !this.#src[this.#pos + 3])
      ) {
        this.#pos += 3;
        this.#skipLine();
        this.#skipWsAndComments();
        continue;
      }
      break;
    }
  }
  #parseDocument(): YamlValue {
    this.#skipWsAndComments();
    if (this.#atEnd()) return null;
    return this.#parseValue(0, false);
  }
  #enterCollection(): void {
    if (this.#depth > this.#maxDepth) this.#err(`nesting depth exceeds ${this.#maxDepth}`);
  }
  #parseValue(indent: number, inFlow: boolean): YamlValue {
    this.#skipSpaces();
    if (this.#atEnd()) return null;
    // Alias: complete node, no properties allowed
    if (this.#peek() === '*') return this.#resolveAlias();
    // Every nested collection recurses through here; each collection parser
    // checks the count, so it bounds the stack for block and flow nesting.
    this.#depth++;
    // Properties: &anchor and/or !!tag (either order, zero or one of each)
    const { anchor, tag } = this.#parseProperties();
    // After properties, skip past any trailing comment or newline to reach value
    this.#skipSpaces();
    if (this.#src[this.#pos] === '#') this.#skipLine();
    if (this.#src[this.#pos] === '\n' || this.#src[this.#pos] === '\r') {
      this.#skipWsAndComments();
    }
    // If we crossed a newline, the content is at a deeper indent than the anchor/tag.
    // Use that indent so block parsers stop at the right dedent level.
    const valueIndent = !inFlow ? Math.max(indent, this.#lineIndent()) : indent;
    let value: YamlValue;
    const ch = this.#peek();
    if (!ch || this.#atEnd()) {
      value = null;
    } else if (
      !inFlow &&
      ch === '?' &&
      (this.#peek(1) === ' ' || this.#peek(1) === '\n' || this.#peek(1) === '\r')
    ) {
      // Complex mapping key at the start of a value position
      value = this.#parseBlockMap(valueIndent);
    } else if (ch === '-' && (this.#peek(1) === ' ' || this.#peek(1) === '\n') && !inFlow) {
      value = this.#parseBlockSeq(valueIndent);
    } else if (ch === '[') {
      value = this.#parseFlowSeq();
    } else if (ch === '{') {
      value = this.#parseFlowMap();
    } else if (ch === '|') {
      value = this.#parseBlockScalar(valueIndent, 'literal');
    } else if (ch === '>') {
      value = this.#parseBlockScalar(valueIndent, 'folded');
    } else if (
      (ch === "'" || ch === '"') &&
      // A quoted scalar followed by `: ` is the first key of a block mapping.
      (inFlow || this.#findBlockMappingColon(valueIndent) === -1)
    ) {
      value = ch === "'" ? this.#parseSingleQuoted() : this.#parseDoubleQuoted();
    } else {
      const colonPos = !inFlow ? this.#findBlockMappingColon(valueIndent) : -1;
      if (colonPos !== -1) {
        value = this.#parseBlockMap(valueIndent);
      } else {
        value = this.#parsePlainScalar(inFlow);
      }
    }
    if (tag !== undefined) value = this.#applyTag(tag, value);
    if (anchor !== undefined) this.#bindAnchor(anchor, value);
    this.#depth--;
    return value;
  }
  // Parses zero or one &anchor and zero or one !!tag in either order.
  #parseProperties(): {
    anchor?: string;
    tag?: string;
  } {
    let anchor: string | undefined;
    let tag: string | undefined;
    while (true) {
      const ch = this.#peek();
      if (ch === '&') {
        if (anchor !== undefined) this.#err('duplicate anchor on same node');
        anchor = this.#parseAnchorName();
        this.#skipSpaces();
      } else if (ch === '!') {
        if (tag !== undefined) this.#err('duplicate tag on same node');
        tag = this.#parseTagName();
        this.#skipSpaces();
      } else {
        break;
      }
    }
    return {
      anchor,
      tag,
    };
  }
  #parseAnchorName(): string {
    this.#pos++;
    const start = this.#pos;
    while (this.#pos < this.#src.length) {
      const c = this.#src[this.#pos]!;
      if (
        (c >= 'A' && c <= 'Z') ||
        (c >= 'a' && c <= 'z') ||
        (c >= '0' && c <= '9') ||
        c === '_' ||
        c === '-'
      ) {
        this.#pos++;
      } else {
        break;
      }
    }
    if (this.#pos === start) this.#err('expected anchor name after &');
    return this.#src.slice(start, this.#pos);
  }
  #parseTagName(): string {
    this.#pos++;
    if (this.#src[this.#pos] !== '!') {
      while (
        this.#pos < this.#src.length &&
        this.#src[this.#pos] !== ' ' &&
        this.#src[this.#pos] !== '\n'
      ) {
        this.#pos++;
      }
      this.#err('local tags not supported (use !! core tags only)');
    }
    this.#pos++;
    const start = this.#pos;
    while (this.#pos < this.#src.length) {
      const c = this.#src[this.#pos]!;
      if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) {
        this.#pos++;
      } else {
        break;
      }
    }
    if (this.#pos === start) this.#err('expected tag name after !!');
    const name = this.#src.slice(start, this.#pos);
    if (!CORE_TAGS.has(name)) this.#err(`unknown core tag: !!${name}`);
    return name;
  }
  #parseAliasName(): string {
    this.#pos++;
    const start = this.#pos;
    while (this.#pos < this.#src.length) {
      const c = this.#src[this.#pos]!;
      if (
        (c >= 'A' && c <= 'Z') ||
        (c >= 'a' && c <= 'z') ||
        (c >= '0' && c <= '9') ||
        c === '_' ||
        c === '-'
      ) {
        this.#pos++;
      } else {
        break;
      }
    }
    if (this.#pos === start) this.#err('expected alias name after *');
    return this.#src.slice(start, this.#pos);
  }
  #resolveAlias(): YamlValue {
    const name = this.#parseAliasName();
    if (!this.#anchors.has(name)) this.#err(`undefined alias: *${name}`);
    this.#chargeExpansion(this.#anchorSize.get(name)!);
    return this.#anchors.get(name)!;
  }
  #applyTag(tag: string, value: YamlValue): YamlValue {
    if (tag === 'str') return value === null ? '' : String(value);
    if (tag === 'int') {
      const raw = typeof value === 'string' ? value : String(value ?? '');
      if (/^[-+]?(?:0|[1-9][0-9]*)$/.test(raw)) return parseInt(raw, 10);
      if (/^0x[0-9a-fA-F]+$/.test(raw)) return parseInt(raw, 16);
      if (/^0o[0-7]+$/.test(raw)) return parseInt(raw.slice(2), 8);
      this.#err(`!!int: cannot parse as integer: ${raw}`);
    }
    if (tag === 'float') {
      const raw = typeof value === 'string' ? value : String(value ?? '');
      if (raw === '.inf' || raw === '+.inf') return Infinity;
      if (raw === '-.inf') return -Infinity;
      if (raw === '.nan') return NaN;
      const n = parseFloat(raw);
      if (isNaN(n)) this.#err(`!!float: cannot parse as float: ${raw}`);
      return n;
    }
    if (tag === 'bool') {
      if (value === true || value === 'true') return true;
      if (value === false || value === 'false') return false;
      this.#err(`!!bool: cannot parse as boolean: ${String(value)}`);
    }
    if (tag === 'null') {
      if (value === null || value === 'null' || value === '~' || value === '') return null;
      this.#err(`!!null: cannot parse as null: ${String(value)}`);
    }
    if (tag === 'seq') {
      if (Array.isArray(value)) return value;
      this.#err('!!seq: value must be a sequence');
    }
    if (tag === 'map') {
      if (this.#isMapping(value)) return value;
      this.#err('!!map: value must be a mapping');
    }
    if (tag === 'binary') {
      if (typeof value !== 'string') this.#err('!!binary: value must be a base64 string');
      return _decodeBase64(value);
    }
    if (tag === 'timestamp') {
      if (typeof value !== 'string') this.#err('!!timestamp: value must be a date string');
      const d = new Date(value);
      if (isNaN(d.getTime())) this.#err(`!!timestamp: invalid date: ${value}`);
      return d;
    }
    this.#err(`unknown core tag: !!${tag}`);
  }
  #bindAnchor(name: string, value: YamlValue): void {
    this.#anchors.set(name, value);
    this.#anchorSize.set(name, _estimateSize(value));
  }
  #chargeExpansion(n: number): void {
    this.#expandedChars += n;
    if (this.#expandedChars > (this.#opts.maxAliasExpansion ?? MAX_ALIAS_EXPANSION)) {
      this.#err('alias expansion limit exceeded');
    }
  }
  #isMapping(v: YamlValue): boolean {
    return (
      v !== null &&
      typeof v === 'object' &&
      !Array.isArray(v) &&
      !(v instanceof Uint8Array) &&
      !(v instanceof Date)
    );
  }
  #insertMappingEntry(
    container: YamlMapping | Map<unknown, YamlValue>,
    key: YamlValue,
    value: YamlValue,
  ): YamlMapping | Map<unknown, YamlValue> {
    if (container instanceof Map) {
      container.set(key, value);
      return container;
    }
    if (typeof key === 'string') {
      (container as YamlMapping)[key] = value;
      return container;
    }
    // Non-string key: promote plain object to Map
    const m = new Map<unknown, YamlValue>();
    for (const [k, v] of Object.entries(container as YamlMapping)) m.set(k, v);
    m.set(key, value);
    return m;
  }
  #applyMerge(
    target: YamlMapping | Map<unknown, YamlValue>,
    src: YamlValue,
  ): YamlMapping | Map<unknown, YamlValue> {
    const sources: Array<YamlMapping | Map<unknown, YamlValue>> = [];
    if (Array.isArray(src)) {
      for (const item of src) {
        if (!this.#isMapping(item))
          this.#err('merge value must be a mapping or sequence of mappings');
        sources.push(item as YamlMapping | Map<unknown, YamlValue>);
      }
    } else if (this.#isMapping(src)) {
      sources.push(src as YamlMapping | Map<unknown, YamlValue>);
    } else {
      this.#err('merge value must be a mapping or sequence of mappings');
    }
    for (const source of sources) {
      const entries: Array<[unknown, YamlValue]> =
        source instanceof Map ? [...source.entries()] : Object.entries(source as YamlMapping);
      for (const [k, v] of entries) {
        const key = k as YamlValue;
        const hasKey =
          target instanceof Map
            ? target.has(key)
            : typeof key === 'string' && key in (target as YamlMapping);
        if (!hasKey) target = this.#insertMappingEntry(target, key, v);
      }
    }
    return target;
  }
  #findBlockMappingColon(indent: number): number {
    let i = this.#pos;
    while (i < this.#src.length) {
      const c = this.#src[i]!;
      if (c === '\n' || c === '\r') return -1;
      if (c === ':' && (this.#src[i + 1] === ' ' || this.#src[i + 1] === '\n' || !this.#src[i + 1]))
        return i;
      // ` #` starts a comment, whose text may contain `: `.
      if (c === '#' && (this.#src[i - 1] === ' ' || this.#src[i - 1] === '\t')) return -1;
      // Only a quote that opens the node starts a quoted scalar; one inside
      // plain text (`don't: x`) is literal.
      if ((c === '"' || c === "'") && i === this.#pos) {
        const q = c;
        i++;
        while (i < this.#src.length && this.#src[i] !== q) {
          if (this.#src[i] === '\\' && q === '"') i++;
          i++;
        }
        i++;
        continue;
      }
      i++;
    }
    return -1;
  }
  #parseBlockMap(indent: number): YamlMapping | Map<unknown, YamlValue> {
    this.#enterCollection();
    let map: YamlMapping | Map<unknown, YamlValue> = {};
    let seenKeys: Set<string> | null = null;
    const checkDupes = !this.#opts.allowDuplicateKeys;
    while (!this.#atEnd()) {
      this.#skipWsAndComments();
      if (this.#atEnd()) break;
      const colIndent = this.#currentCol();
      if (colIndent < indent) break;
      if (this.#src.startsWith('---', this.#pos) || this.#src.startsWith('...', this.#pos)) break;
      this.#skipSpaces();
      let key: YamlValue;
      let isMerge = false;
      if (
        this.#peek() === '?' &&
        (this.#peek(1) === ' ' || this.#peek(1) === '\n' || this.#peek(1) === '\r')
      ) {
        // Complex key: ? <value>
        this.#pos++;
        this.#skipSpaces();
        if (this.#src[this.#pos] === '\n' || this.#src[this.#pos] === '\r')
          this.#skipWsAndComments();
        key = this.#atEnd() ? null : this.#parseValue(colIndent + 1, false);
        this.#skipWsAndComments();
        if (this.#src[this.#pos] !== ':') this.#err('expected ":" after complex mapping key');
        this.#pos++;
        if (this.#src[this.#pos] === ' ') this.#pos++;
      } else if (
        this.#src.startsWith('<<', this.#pos) &&
        (this.#src[this.#pos + 2] === ':' ||
          this.#src[this.#pos + 2] === ' ' ||
          this.#src[this.#pos + 2] === '\n' ||
          !this.#src[this.#pos + 2])
      ) {
        // Merge key: <<: <value>
        isMerge = true;
        this.#pos += 2;
        this.#skipSpaces();
        if (this.#src[this.#pos] !== ':') this.#err('expected ":" after <<');
        this.#pos++;
        if (this.#src[this.#pos] === ' ') this.#pos++;
        key = '<<';
      } else {
        // Regular key (with optional anchor/tag)
        const { anchor: keyAnchor, tag: keyTag } = this.#parseProperties();
        if (this.#peek() === '*') {
          key = this.#resolveAlias();
        } else {
          key = this.#parseKey();
        }
        if (keyTag !== undefined) key = this.#applyTag(keyTag, key);
        if (keyAnchor !== undefined) this.#bindAnchor(keyAnchor, key);
        this.#skipSpaces();
        if (!this.#src.startsWith(': ', this.#pos) && this.#src[this.#pos] !== ':') {
          this.#err('expected ": " after mapping key');
        }
        this.#pos++;
        if (this.#src[this.#pos] === ' ') this.#pos++;
      }
      // Duplicate key check
      if (checkDupes) {
        if (
          seenKeys === null &&
          !isMerge &&
          typeof key === 'string' &&
          key !== '__proto__' &&
          !(map instanceof Map)
        ) {
          if (Object.hasOwn(map, key)) this.#err(`duplicate key: ${key}`);
        } else {
          if (seenKeys === null) {
            seenKeys = new Set<string>();
            if (map instanceof Map) {
              for (const k of map.keys()) {
                seenKeys.add(typeof k === 'string' ? k : JSON.stringify(k));
              }
            } else {
              for (const k of Object.keys(map)) seenKeys.add(k);
            }
          }
          const keyStr = typeof key === 'string' ? key : JSON.stringify(key);
          if (seenKeys.has(keyStr)) this.#err(`duplicate key: ${keyStr}`);
          seenKeys.add(keyStr);
        }
      }
      // Value
      this.#skipSpaces();
      let value: YamlValue;
      if (this.#src[this.#pos] === '\n' || this.#src[this.#pos] === '\r' || this.#atEnd()) {
        this.#skipWsAndComments();
        if (this.#atEnd()) {
          if (!isMerge) map = this.#insertMappingEntry(map, key, null);
          break;
        }
        const nextIndent = this.#lineIndent();
        if (nextIndent === colIndent && this.#atSequenceEntry()) {
          // A block sequence may sit at its parent key's indentation.
          value = this.#parseBlockSeq(colIndent);
        } else if (nextIndent <= colIndent) {
          if (!isMerge) map = this.#insertMappingEntry(map, key, null);
          continue;
        } else {
          value = this.#parseValue(nextIndent, false);
        }
      } else {
        value = this.#parseValue(colIndent, false);
        this.#skipSpaces();
        this.#skipComment();
      }
      if (isMerge) {
        map = this.#applyMerge(map, value);
      } else {
        map = this.#insertMappingEntry(map, key, value);
      }
    }
    return map;
  }
  // Whether the cursor (at the first content of a line) starts a `- ` entry.
  #atSequenceEntry(): boolean {
    const next = this.#peek(1);
    return this.#peek() === '-' && (next === ' ' || next === '\n' || next === '');
  }
  #parseKey(): string {
    const ch = this.#peek();
    if (ch === "'") return this.#parseSingleQuoted() as string;
    if (ch === '"') return this.#parseDoubleQuoted() as string;
    const start = this.#pos;
    while (this.#pos < this.#src.length) {
      const c = this.#src[this.#pos]!;
      if (c === '\n' || c === '\r') break;
      if (
        c === ':' &&
        (this.#src[this.#pos + 1] === ' ' ||
          this.#src[this.#pos + 1] === '\n' ||
          !this.#src[this.#pos + 1])
      )
        break;
      this.#pos++;
    }
    return this.#src.slice(start, this.#pos).trim();
  }
  #parseBlockSeq(indent: number): YamlValue[] {
    this.#enterCollection();
    const arr: YamlValue[] = [];
    while (!this.#atEnd()) {
      this.#skipWsAndComments();
      if (this.#atEnd()) break;
      const colIndent = this.#currentCol();
      if (colIndent < indent) break;
      if (this.#src.startsWith('---', this.#pos) || this.#src.startsWith('...', this.#pos)) break;
      this.#skipSpaces();
      if (this.#src[this.#pos] !== '-') break;
      if (this.#src[this.#pos + 1] !== ' ' && this.#src[this.#pos + 1] !== '\n') break;
      this.#pos++;
      if (this.#src[this.#pos] === ' ') this.#pos++;
      let value: YamlValue;
      this.#skipSpaces();
      if (this.#src[this.#pos] === '\n' || this.#src[this.#pos] === '\r' || this.#atEnd()) {
        this.#skipWsAndComments();
        const nextIndent = this.#atEnd() ? -1 : this.#lineIndent();
        // An entry with nothing nested deeper (`-` then a sibling) is null.
        value = nextIndent <= colIndent ? null : this.#parseValue(nextIndent, false);
      } else {
        const inlineIndent = this.#currentCol();
        value = this.#parseValue(inlineIndent, false);
        this.#skipSpaces();
        this.#skipComment();
      }
      arr.push(value);
    }
    return arr;
  }
  #parseFlowSeq(): YamlValue[] {
    this.#enterCollection();
    this.#pos++;
    const arr: YamlValue[] = [];
    this.#skipWsAndComments();
    if (this.#src[this.#pos] === ']') {
      this.#pos++;
      return arr;
    }
    while (!this.#atEnd()) {
      this.#skipWsAndComments();
      arr.push(this.#parseValue(0, true));
      this.#skipWsAndComments();
      if (this.#src[this.#pos] === ',') {
        this.#pos++;
        continue;
      }
      if (this.#src[this.#pos] === ']') {
        this.#pos++;
        return arr;
      }
      this.#err('expected ] or , in flow sequence');
    }
    this.#err('unterminated flow sequence');
  }
  #parseFlowMap(): YamlMapping | Map<unknown, YamlValue> {
    this.#enterCollection();
    this.#pos++;
    let map: YamlMapping | Map<unknown, YamlValue> = {};
    let seenKeys: Set<string> | null = null;
    const checkDupes = !this.#opts.allowDuplicateKeys;
    this.#skipWsAndComments();
    if (this.#src[this.#pos] === '}') {
      this.#pos++;
      return map;
    }
    while (!this.#atEnd()) {
      this.#skipWsAndComments();
      let key: YamlValue;
      let isMerge = false;
      if (this.#peek() === '?' && (this.#peek(1) === ' ' || this.#peek(1) === '\n')) {
        // Complex key in flow context
        this.#pos++;
        this.#skipSpaces();
        key = this.#parseValue(0, true);
        this.#skipWsAndComments();
        if (this.#src[this.#pos] === ':') this.#pos++;
        this.#skipSpaces();
      } else if (
        this.#src.startsWith('<<', this.#pos) &&
        (this.#src[this.#pos + 2] === ':' || this.#src[this.#pos + 2] === ' ')
      ) {
        isMerge = true;
        this.#pos += 2;
        this.#skipWsAndComments();
        if (this.#src[this.#pos] === ':') this.#pos++;
        this.#skipSpaces();
        key = '<<';
      } else {
        const { anchor: keyAnchor, tag: keyTag } = this.#parseProperties();
        if (this.#peek() === '*') {
          key = this.#resolveAlias();
        } else {
          key = this.#parseKey();
        }
        if (keyTag !== undefined) key = this.#applyTag(keyTag, key);
        if (keyAnchor !== undefined) this.#bindAnchor(keyAnchor, key);
        this.#skipWsAndComments();
        if (this.#src[this.#pos] === ':') this.#pos++;
        this.#skipSpaces();
      }
      if (checkDupes) {
        if (
          seenKeys === null &&
          !isMerge &&
          typeof key === 'string' &&
          key !== '__proto__' &&
          !(map instanceof Map)
        ) {
          if (Object.hasOwn(map, key)) this.#err(`duplicate key: ${key}`);
        } else {
          if (seenKeys === null) {
            seenKeys = new Set<string>();
            if (map instanceof Map) {
              for (const k of map.keys()) {
                seenKeys.add(typeof k === 'string' ? k : JSON.stringify(k));
              }
            } else {
              for (const k of Object.keys(map)) seenKeys.add(k);
            }
          }
          const keyStr = typeof key === 'string' ? key : JSON.stringify(key);
          if (seenKeys.has(keyStr)) this.#err(`duplicate key: ${keyStr}`);
          seenKeys.add(keyStr);
        }
      }
      const value = this.#parseValue(0, true);
      if (isMerge) {
        map = this.#applyMerge(map, value);
      } else {
        map = this.#insertMappingEntry(map, key, value);
      }
      this.#skipWsAndComments();
      if (this.#src[this.#pos] === ',') {
        this.#pos++;
        continue;
      }
      if (this.#src[this.#pos] === '}') {
        this.#pos++;
        return map;
      }
      this.#err('expected } or , in flow mapping');
    }
    this.#err('unterminated flow mapping');
  }
  #parseBlockScalar(indent: number, style: 'literal' | 'folded'): string {
    this.#pos++;
    let chomp: 'strip' | 'clip' | 'keep' = 'clip';
    let explicitIndent = 0;
    while (!this.#atEnd() && this.#src[this.#pos] !== '\n') {
      const ch = this.#src[this.#pos]!;
      if (ch === '-') {
        chomp = 'strip';
        this.#pos++;
      } else if (ch === '+') {
        chomp = 'keep';
        this.#pos++;
      } else if (ch >= '1' && ch <= '9') {
        explicitIndent = parseInt(ch, 10);
        this.#pos++;
      } else this.#pos++;
    }
    if (!this.#atEnd()) {
      this.#pos++;
    }
    const lines: string[] = [];
    let blockIndent = -1;
    let trailingEmpty = 0;
    while (!this.#atEnd()) {
      let spaces = 0;
      const lineStart = this.#pos;
      while (this.#pos < this.#src.length && this.#src[this.#pos] === ' ') {
        spaces++;
        this.#pos++;
      }
      if (this.#src[this.#pos] === '\n' || this.#src[this.#pos] === '\r' || this.#atEnd()) {
        lines.push('');
        if (!this.#atEnd()) {
          this.#pos++;
        }
        trailingEmpty++;
        continue;
      }
      if (blockIndent === -1) blockIndent = explicitIndent || spaces;
      if (spaces < blockIndent) {
        this.#pos = lineStart;
        break;
      }
      const content = spaces - blockIndent;
      const textStart = this.#pos;
      const nl = this.#src.indexOf('\n', textStart);
      const lineEnd = nl === -1 ? this.#src.length : nl;
      const contentEnd =
        lineEnd > textStart && this.#src.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
      const slice = this.#src.slice(textStart, contentEnd);
      const line = content > 0 ? ' '.repeat(content) + slice : slice;
      this.#pos = nl === -1 ? this.#src.length : nl + 1;
      lines.push(line);
      trailingEmpty = 0;
    }
    let result: string;
    if (style === 'literal') {
      result = lines.join('\n');
    } else {
      const parts: string[] = [];
      let pending = '';
      for (const line of lines) {
        if (line === '') {
          if (pending) {
            parts.push(pending);
            pending = '';
          }
          parts.push('');
        } else {
          pending = pending ? pending + ' ' + line : line;
        }
      }
      if (pending) parts.push(pending);
      result = parts.join('\n');
    }
    if (chomp === 'strip') result = result.replace(/\n+$/, '');
    else if (chomp === 'clip') result = result.replace(/\n+$/, '') + '\n';
    return result;
  }
  #parseSingleQuoted(): string {
    this.#pos++;
    let s = '';
    while (this.#pos < this.#src.length) {
      const ch = this.#src[this.#pos]!;
      if (ch === "'") {
        this.#pos++;
        if (this.#src[this.#pos] === "'") {
          s += "'";
          this.#pos++;
          continue;
        }
        return s;
      }
      s += ch;
      this.#pos++;
    }
    this.#err('unterminated single-quoted scalar');
  }
  #parseDoubleQuoted(): string {
    this.#pos++;
    let s = '';
    while (this.#pos < this.#src.length) {
      const ch = this.#src[this.#pos]!;
      if (ch === '"') {
        this.#pos++;
        return s;
      }
      if (ch === '\\') {
        this.#pos++;
        const esc = this.#src[this.#pos]!;
        this.#pos++;
        switch (esc) {
          case 'n':
            s += '\n';
            break;
          case 't':
            s += '	';
            break;
          case 'r':
            s += '\r';
            break;
          case '"':
            s += '"';
            break;
          case '\\':
            s += '\\';
            break;
          case '/':
            s += '/';
            break;
          case 'b':
            s += '\b';
            break;
          case 'f':
            s += '\f';
            break;
          case 'u': {
            const hex = this.#src.slice(this.#pos, this.#pos + 4);
            this.#pos += 4;
            s += String.fromCodePoint(parseInt(hex, 16));
            break;
          }
          case 'U': {
            const hex = this.#src.slice(this.#pos, this.#pos + 8);
            this.#pos += 8;
            s += String.fromCodePoint(parseInt(hex, 16));
            break;
          }
          case '\n':
            break;
          default:
            s += esc;
        }
        continue;
      }
      s += ch;
      this.#pos++;
    }
    this.#err('unterminated double-quoted scalar');
  }
  #parsePlainScalar(inFlow: boolean): YamlValue {
    const start = this.#pos;
    while (this.#pos < this.#src.length) {
      const ch = this.#src[this.#pos]!;
      if (ch === '\n' || ch === '\r') break;
      if (inFlow && (ch === ',' || ch === '}' || ch === ']')) break;
      if (ch === ':' && (this.#src[this.#pos + 1] === ' ' || !this.#src[this.#pos + 1])) break;
      if (ch === '#' && this.#src[this.#pos - 1] === ' ') break;
      this.#pos++;
    }
    const raw = this.#src.slice(start, this.#pos).trim();
    return _resolveScalar(raw);
  }
}
// ---------------------------------------------------------------------------
// Core schema scalar resolution (YAML 1.2)
// ---------------------------------------------------------------------------
function _resolveScalar(raw: string): YamlValue {
  if (raw === 'null' || raw === '~' || raw === '') return null;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === '.inf' || raw === '+.inf') return Infinity;
  if (raw === '-.inf') return -Infinity;
  if (raw === '.nan') return NaN;
  if (/^[-+]?(?:0|[1-9][0-9]*)$/.test(raw)) return parseInt(raw, 10);
  if (/^0x[0-9a-fA-F]+$/.test(raw)) return parseInt(raw, 16);
  if (/^0o[0-7]+$/.test(raw)) return parseInt(raw.slice(2), 8);
  if (/^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$/.test(raw))
    return parseFloat(raw);
  return raw;
}
function _estimateSize(value: YamlValue): number {
  if (value === null) return 4;
  if (typeof value === 'boolean') return 5;
  if (typeof value === 'number') return String(value).length;
  if (typeof value === 'string') return value.length + 2;
  if (value instanceof Uint8Array) return Math.ceil((value.byteLength * 4) / 3) + 10;
  if (value instanceof Date) return 30;
  if (Array.isArray(value)) {
    let s = 2;
    for (const e of value) s += _estimateSize(e) + 2;
    return s;
  }
  if (value instanceof Map) {
    let s = 2;
    for (const [k, v] of value) s += _estimateSize(k as YamlValue) + 2 + _estimateSize(v) + 2;
    return s;
  }
  let s = 2;
  for (const [k, v] of Object.entries(value as YamlMapping))
    s += k.length + 2 + _estimateSize(v) + 2;
  return s;
}
function _decodeBase64(s: string): Uint8Array {
  // !!binary scalars may be folded or indented with any YAML whitespace.
  return decodeBase64(s.replace(/\s/g, ''));
}
// ---------------------------------------------------------------------------
// Stringifier
// ---------------------------------------------------------------------------
class YamlStringifier {
  #indent: number;
  #refCounts: Map<object, number> = new Map();
  #anchorIds: Map<
    object,
    {
      id: number;
      emitted: boolean;
    }
  > = new Map();
  #nextId: number = 0;
  constructor(indent: number) {
    this.#indent = indent;
  }
  stringify(value: YamlValue): string {
    this.#countRefs(value);
    for (const [obj, count] of this.#refCounts) {
      if (count >= 2)
        this.#anchorIds.set(obj, {
          id: ++this.#nextId,
          emitted: false,
        });
    }
    return this.#val(value, 0) + '\n';
  }
  #countRefs(value: YamlValue): void {
    if (value === null || typeof value !== 'object') return;
    const obj = value as object;
    const prev = this.#refCounts.get(obj) ?? 0;
    this.#refCounts.set(obj, prev + 1);
    if (prev > 0) return;
    if (value instanceof Uint8Array || value instanceof Date) return;
    if (Array.isArray(value)) {
      for (const e of value) this.#countRefs(e);
    } else if (value instanceof Map) {
      for (const [k, v] of value) {
        this.#countRefs(k as YamlValue);
        this.#countRefs(v);
      }
    } else {
      for (const v of Object.values(value as YamlMapping)) this.#countRefs(v);
    }
  }
  #val(v: YamlValue, depth: number): string {
    if (v !== null && typeof v === 'object') {
      const info = this.#anchorIds.get(v as object);
      if (info) {
        if (info.emitted) return `*a${info.id}`;
        info.emitted = true;
        const content = this.#valContent(v, depth);
        return content.startsWith('\n') ? `&a${info.id}${content}` : `&a${info.id} ${content}`;
      }
    }
    return this.#valContent(v, depth);
  }
  #valContent(v: YamlValue, depth: number): string {
    if (v === null) return 'null';
    if (typeof v === 'boolean') return String(v);
    if (typeof v === 'number') {
      if (isNaN(v)) return '.nan';
      if (!isFinite(v)) return v > 0 ? '.inf' : '-.inf';
      return String(v);
    }
    if (typeof v === 'string') return this.#str(v);
    if (v instanceof Uint8Array) return `!!binary ${encodeBase64(v)}`;
    if (v instanceof Date) return `!!timestamp ${v.toISOString()}`;
    if (Array.isArray(v)) return this.#seq(v, depth);
    if (v instanceof Map) return this.#mapMap(v, depth);
    return this.#map(v as YamlMapping, depth);
  }
  #str(s: string): string {
    if (s === '') return "''";
    if (_resolveScalar(s) !== s) return `'${s.replace(/'/g, "''")}'`;
    if (/[:\[\]{},#&*!|>'"%@`]/.test(s[0]!)) return `'${s.replace(/'/g, "''")}'`;
    if (s.includes('\n')) return `'${s.replace(/'/g, "''")}'`;
    return s;
  }
  #seq(arr: YamlValue[], depth: number): string {
    if (arr.length === 0) return '[]';
    const pad = ' '.repeat(this.#indent * depth);
    const inline = arr.every((e) => e !== null && typeof e !== 'object');
    if (inline && arr.length <= 5) {
      const items = arr.map((e) => this.#val(e, 0)).join(', ');
      if (items.length < 60) return `[${items}]`;
    }
    return arr
      .map((e) => {
        const v = this.#val(e, depth + 1);
        return `\n${pad}- ${v}`;
      })
      .join('');
  }
  #map(obj: YamlMapping, depth: number): string {
    const keys = Object.keys(obj);
    if (keys.length === 0) return '{}';
    const pad = ' '.repeat(this.#indent * depth);
    return keys
      .map((k) => {
        const key = this.#str(k);
        const v = obj[k]!;
        const valStr = this.#val(v, depth + 1);
        const sep = valStr.startsWith('\n') ? ':' : ': ';
        return `\n${pad}${key}${sep}${valStr}`;
      })
      .join('');
  }
  #mapMap(m: Map<unknown, YamlValue>, depth: number): string {
    if (m.size === 0) return '{}';
    const pad = ' '.repeat(this.#indent * depth);
    const lines: string[] = [];
    for (const [k, v] of m) {
      const valStr = this.#val(v, depth + 1);
      const isComplex =
        typeof k !== 'string' && typeof k !== 'number' && typeof k !== 'boolean' && k !== null;
      if (isComplex) {
        const keyStr = this.#val(k as YamlValue, depth + 1);
        const sep = valStr.startsWith('\n') ? '' : ' ';
        lines.push(`\n${pad}? ${keyStr}\n${pad}:${sep}${valStr}`);
      } else {
        const key = this.#str(typeof k === 'string' ? k : String(k));
        const sep = valStr.startsWith('\n') ? ':' : ': ';
        lines.push(`\n${pad}${key}${sep}${valStr}`);
      }
    }
    return lines.join('');
  }
}
