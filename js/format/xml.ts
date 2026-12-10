/**
 * fino:format/xml - XML 1.0 + Namespaces parser and serializer.
 *
 * XML is a structured markup format used for documents, feeds, config files,
 * protocols, and interchange with older systems. This module parses XML into a
 * compact document tree, streams SAX-style events from async byte sources, and
 * serializes document trees back to XML text.
 *
 * The parser enforces XML well-formedness and XML Namespaces rules. It parses
 * internal DTD entity definitions for expansion, but it is not a validating
 * DTD processor. External entities are disabled by default to avoid XXE
 * vulnerabilities. Entity expansion and nesting depth are bounded to reduce
 * billion-laughs style attacks. Callers that supply `resolveExternalEntities`
 * are responsible for their own network, filesystem, and trust boundaries.
 *
 * Serialization is structural, not text-exact. The serializer emits the
 * document root, escapes text and attributes, and can add an XML declaration,
 * but it does not preserve prolog nodes, trailing comments or processing
 * instructions, original entity spelling, or namespace declaration attributes
 * consumed during namespace resolution. Use `namespaces: false` when a caller
 * needs namespace declaration attributes to remain ordinary attributes.
 *
 * `parseStream()` is an incremental SAX-style parser over async byte sources.
 * It parses each token exactly once as its bytes arrive and retains only the
 * unconsumed tail of the input, so memory is bounded by the largest single
 * token (tag, text run, comment, CDATA section, or processing instruction)
 * rather than by the document size.
 *
 * XML 1.0 / Namespaces conformance matrix:
 *
 * | Area | Status |
 * | --- | --- |
 * | Document/root structure | Enforces exactly one root element and rejects element content after the root. |
 * | Names and QNames | Validates XML names, namespace QNames, unbound prefixes, and reserved `xml`/`xmlns` namespace use. |
 * | Duplicate attributes | Rejects duplicate raw attributes and duplicate expanded names after namespace resolution. |
 * | Entity/reference handling | Expands predefined, numeric, and internal DTD entities; rejects undefined, recursive, invalid-character, and external entities unless explicitly resolved. |
 * | Comments, CDATA, PI, and prolog | Parses comments, CDATA, processing instructions, and supported prolog nodes while enforcing XML character validity and comment/CDATA delimiters. |
 * | XML declaration | Parses and skips a leading XML declaration; `xml` processing-instruction targets outside that declaration path are rejected. |
 * | Serializer normalization | Emits structural XML, escapes text and attributes, and can add a declaration; it does not preserve entity spelling, consumed namespace declarations, or text-exact prolog/trailer nodes. |
 * | `parseStream()` limits | Incremental: each token is parsed once, retained memory is bounded by the largest token, and events match `parse()` (prolog nodes are consumed without events). |
 * | XXE/entity/depth safety | External entities are disabled by default, entity expansion is capped, recursive entities are rejected, and element depth is bounded. |
 * | Intentional non-goals | DTD validation and text-exact prolog round-tripping are outside the supported surface. |
 *
 * Two output surfaces:
 *   - Tree (DOM-lite):  parse(input)  -> XmlDocument
 *   - SAX/streaming:   parseStream(src) -> AsyncIterableIterator<XmlEvent>
 *
 * ```ts no_run
 * import { parse, stringify } from 'fino:format/xml';
 *
 * const doc = parse('<root attr="v"><child>text</child></root>');
 * doc.root.name;             // 'root'
 * doc.root.children[0].type; // 'element'
 * const xml = stringify(doc, { xmlDeclaration: true });
 * ```
 *
 * ```ts no_run
 * import { parseStream } from 'fino:format/xml';
 *
 * for await (const event of parseStream(byteSource)) {
 *   if (event.type === 'startElement') console.log(event.name);
 * }
 * ```
 *
 * Useful references:
 *   - XML 1.0: https://www.w3.org/TR/xml/
 *   - Namespaces in XML: https://www.w3.org/TR/xml-names/
 *   - OWASP XXE guidance: https://owasp.org/www-community/vulnerabilities/XML_External_Entity_(XXE)_Processing
 */
import { ParseError } from 'fino:parsing/scanner';
import { XmlEventReader, XmlParser } from 'internal:format/xml';
// ---------------------------------------------------------------------------
// Node types
// ---------------------------------------------------------------------------
/**
 * Error thrown when XML input is not well-formed or violates parser limits.
 *
 * The error inherits source location and diagnostic rendering from
 * `ParseError`. External entity rejection, entity expansion limits, nesting
 * depth limits, undefined entities, and mismatched close tags are reported
 * through this type.
 *
 * ```ts no_run
 * import { XmlParseError, parse } from 'fino:format/xml';
 *
 * try {
 *   parse('<root>');
 * } catch (error) {
 *   if (error instanceof XmlParseError) console.error(error.render());
 * }
 * ```
 */
export class XmlParseError extends ParseError {
  /**
   * Error name reported by `XmlParseError` instances.
   *
   * Always the string `"XmlParseError"`, which distinguishes XML errors from
   * other `ParseError` subtypes in logs and `error.name` checks without an
   * `instanceof` test.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/xml';
   *
   * try {
   *   parse('<root>');
   * } catch (error) {
   *   if ((error as Error).name === 'XmlParseError') console.error('bad XML');
   * }
   * ```
   */
  name = 'XmlParseError';
}
/**
 * Parsed XML document tree.
 *
 * A document contains exactly one root element. Processing instructions,
 * comments, and doctypes before the root are preserved in `prolog`; trailing
 * processing instructions and comments are accepted but not retained.
 *
 * ```ts no_run
 * import { parse, type XmlDocument } from 'fino:format/xml';
 *
 * const document: XmlDocument = parse('<?xml version="1.0"?><root />');
 * document.root.name;
 * ```
 */
export interface XmlDocument {
  /**
   * Discriminator for XML document values.
   *
   * Always the string literal `"document"`.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/xml';
   *
   * parse('<root />').type;
   * ```
   */
  type: 'document';
  /**
   * Root element of the document.
   *
   * XML requires exactly one root element; missing or additional element
   * content throws during parsing.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/xml';
   *
   * const root = parse('<root><child /></root>').root;
   * ```
   */
  root: XmlElement;
  /**
   * Processing instructions, comments, and doctypes before the root element.
   *
   * The XML declaration is parsed and skipped rather than added as a prolog
   * processing instruction.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/xml';
   *
   * const prolog = parse('<!-- note --><root />').prolog;
   * ```
   */
  prolog: XmlNode[];
}
/**
 * Element node with namespace metadata, attributes, and child nodes.
 *
 * With namespace processing enabled, `name` is the local name, `prefix`
 * contains the source prefix when present, and `namespace` contains the
 * resolved namespace URI or `null`.
 *
 * ```ts no_run
 * import { parse, type XmlElement } from 'fino:format/xml';
 *
 * const element: XmlElement = parse('<x:root xmlns:x="urn:x" />').root;
 * element.namespace; // 'urn:x'
 * ```
 */
export interface XmlElement {
  /**
   * Discriminator for element nodes.
   *
   * Always the string literal `"element"`.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/xml';
   *
   * parse('<root />').root.type;
   * ```
   */
  type: 'element';
  /**
   * Element name.
   *
   * When namespaces are enabled, this is the local name without prefix. When
   * `namespaces: false`, this preserves the qualified source name.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/xml';
   *
   * parse('<x:root xmlns:x="urn:x" />').root.name;
   * ```
   */
  name: string;
  /**
   * Source namespace prefix, or `null` when absent or namespace processing is disabled.
   *
   * Prefixes are preserved for serialization, but namespace declaration
   * attributes themselves are not included in `attributes`.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/xml';
   *
   * parse('<x:root xmlns:x="urn:x" />').root.prefix;
   * ```
   */
  prefix: string | null;
  /**
   * Resolved namespace URI, or `null` when none is in scope.
   *
   * Set `namespaces: false` to disable namespace resolution entirely.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/xml';
   *
   * parse('<root xmlns="urn:default" />').root.namespace;
   * ```
   */
  namespace: string | null;
  /**
   * Element attributes as string values.
   *
   * Attribute entity references are expanded. Namespace declaration attributes
   * are consumed for namespace resolution and omitted from this record.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/xml';
   *
   * parse('<root id="a" />').root.attributes.id;
   * ```
   */
  attributes: Record<string, string>;
  /**
   * Child nodes in source order.
   *
   * Text nodes may be omitted when `trim` removes all text content. Self-closing
   * elements have an empty child array.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/xml';
   *
   * parse('<root>text<child /></root>').root.children;
   * ```
   */
  children: XmlNode[];
}
/**
 * Text node.
 *
 * Entity and character references have already been expanded. When
 * `XmlParseOptions.trim` is true, all-whitespace text nodes are omitted.
 *
 * ```ts no_run
 * import { parse, type XmlText } from 'fino:format/xml';
 *
 * const node = parse('<root>hello</root>').root.children[0] as XmlText;
 * node.data;
 * ```
 */
export interface XmlText {
  /**
   * Discriminator for text nodes.
   *
   * Always the string literal `"text"`.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/xml';
   *
   * parse('<root>hello</root>').root.children[0]?.type;
   * ```
   */
  type: 'text';
  /**
   * Text content after entity expansion.
   *
   * The string is not HTML-escaped; escape it when embedding in another output
   * format.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/xml';
   *
   * (parse('<root>&amp;</root>').root.children[0] as { data: string }).data;
   * ```
   */
  data: string;
}
/**
 * CDATA node.
 *
 * CDATA contents are returned as text data without interpreting markup inside
 * the section. The serializer emits the data inside a CDATA section.
 *
 * ```ts no_run
 * import { parse, type XmlCData } from 'fino:format/xml';
 *
 * const node = parse('<root><![CDATA[<x>]]></root>').root.children[0] as XmlCData;
 * node.data;
 * ```
 */
export interface XmlCData {
  /**
   * Discriminator for CDATA nodes.
   *
   * Always the string literal `"cdata"`.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/xml';
   *
   * parse('<root><![CDATA[x]]></root>').root.children[0]?.type;
   * ```
   */
  type: 'cdata';
  /**
   * Raw CDATA section content.
   *
   * The closing `]]>` delimiter is not included.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/xml';
   *
   * (parse('<root><![CDATA[x]]></root>').root.children[0] as { data: string }).data;
   * ```
   */
  data: string;
}
/**
 * XML comment node.
 *
 * Comment text excludes the `<!--` and `-->` delimiters. XML forbids `--`
 * inside comments, and such input throws during parsing.
 *
 * ```ts no_run
 * import { parse, type XmlComment } from 'fino:format/xml';
 *
 * const comment = parse('<!-- note --><root />').prolog[0] as XmlComment;
 * comment.data;
 * ```
 */
export interface XmlComment {
  /**
   * Discriminator for comment nodes.
   *
   * Always the string literal `"comment"`.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/xml';
   *
   * parse('<!-- note --><root />').prolog[0]?.type;
   * ```
   */
  type: 'comment';
  /**
   * Comment content without delimiters.
   *
   * The string is not escaped. Do not insert untrusted comments into another
   * document format without escaping.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/xml';
   *
   * (parse('<!-- note --><root />').prolog[0] as { data: string }).data;
   * ```
   */
  data: string;
}
/**
 * Processing instruction node.
 *
 * The XML declaration is parsed but skipped from document `prolog`; other
 * processing instructions are retained with their target and data.
 *
 * ```ts no_run
 * import { parse, type XmlPI } from 'fino:format/xml';
 *
 * const pi = parse('<?xml-stylesheet href="style.css"?><root />').prolog[0] as XmlPI;
 * pi.target;
 * ```
 */
export interface XmlPI {
  /**
   * Discriminator for processing instruction nodes.
   *
   * Always the string literal `"pi"`.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/xml';
   *
   * parse('<?go now?><root />').prolog[0]?.type;
   * ```
   */
  type: 'pi';
  /**
   * Processing instruction target.
   *
   * The target keeps its source spelling. Targets that match `xml`
   * case-insensitively are reserved: they are consumed as the XML declaration
   * at the start of a document and rejected anywhere else.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/xml';
   *
   * (parse('<?go now?><root />').prolog[0] as { target: string }).target;
   * ```
   */
  target: string;
  /**
   * Processing instruction data after the target.
   *
   * Surrounding whitespace is trimmed by the parser. Empty processing
   * instructions use an empty string.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/xml';
   *
   * (parse('<?go now?><root />').prolog[0] as { data: string }).data;
   * ```
   */
  data: string;
}
/**
 * Doctype declaration node.
 *
 * Internal entity declarations are parsed for expansion. External entities are
 * rejected unless a resolver is explicitly provided in parse options.
 *
 * ```ts no_run
 * import { parse, type XmlDoctype } from 'fino:format/xml';
 *
 * const doc = parse('<!DOCTYPE root><root />').prolog[0] as XmlDoctype;
 * doc.data;
 * ```
 */
export interface XmlDoctype {
  /**
   * Discriminator for doctype nodes.
   *
   * Always the string literal `"doctype"`.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/xml';
   *
   * parse('<!DOCTYPE root><root />').prolog[0]?.type;
   * ```
   */
  type: 'doctype';
  /**
   * Doctype declaration content without the `<!DOCTYPE` wrapper.
   *
   * Internal subset details are preserved only as parser output text, not as a
   * rich DTD model.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/xml';
   *
   * (parse('<!DOCTYPE root><root />').prolog[0] as { data: string }).data;
   * ```
   */
  data: string;
}
/**
 * Any non-document XML node returned in the tree model.
 *
 * Use the `type` discriminator before accessing node-specific fields.
 *
 * ```ts no_run
 * import { parse, type XmlNode } from 'fino:format/xml';
 *
 * const node: XmlNode | undefined = parse('<root>text</root>').root.children[0];
 * if (node?.type === 'text') console.log(node.data);
 * ```
 */
export type XmlNode = XmlElement | XmlText | XmlCData | XmlComment | XmlPI | XmlDoctype;
/**
 * SAX-style parse event emitted by `parseStream()`.
 *
 * Events are yielded in document order after the prolog. Start element events
 * contain resolved namespace metadata and attributes; end element events
 * contain only the element name.
 *
 * ```ts no_run
 * import { parseStream, type XmlEvent } from 'fino:format/xml';
 *
 * async function handle(event: XmlEvent) {
 *   if (event.type === 'text') console.log(event.data);
 * }
 * ```
 */
export type XmlEvent =
  | {
      /**
       * Discriminator for start-element events.
       *
       * ```ts no_run
       * import type { XmlEvent } from 'fino:format/xml';
       *
       * const event: XmlEvent = { type: 'startElement', name: 'root', prefix: null, namespace: null, attributes: {} };
       * event.type;
       * ```
       */
      type: 'startElement';
      /**
       * Element name for the start tag.
       *
       * With namespaces enabled, this is the local name.
       *
       * ```ts no_run
       * import type { XmlEvent } from 'fino:format/xml';
       *
       * const event: XmlEvent = { type: 'startElement', name: 'root', prefix: null, namespace: null, attributes: {} };
       * event.name;
       * ```
       */
      name: string;
      /**
       * Source namespace prefix, or `null`.
       *
       * ```ts no_run
       * import type { XmlEvent } from 'fino:format/xml';
       *
       * const event: XmlEvent = { type: 'startElement', name: 'root', prefix: 'x', namespace: 'urn:x', attributes: {} };
       * event.prefix;
       * ```
       */
      prefix: string | null;
      /**
       * Resolved namespace URI, or `null` when none is in scope.
       *
       * ```ts no_run
       * import type { XmlEvent } from 'fino:format/xml';
       *
       * const event: XmlEvent = { type: 'startElement', name: 'root', prefix: null, namespace: 'urn:x', attributes: {} };
       * event.namespace;
       * ```
       */
      namespace: string | null;
      /**
       * Start-tag attributes as expanded string values.
       *
       * Namespace declaration attributes are omitted when namespace processing is
       * enabled.
       *
       * ```ts no_run
       * import type { XmlEvent } from 'fino:format/xml';
       *
       * const event: XmlEvent = { type: 'startElement', name: 'root', prefix: null, namespace: null, attributes: { id: 'a' } };
       * event.attributes.id;
       * ```
       */
      attributes: Record<string, string>;
    }
  | {
      /**
       * Discriminator for end-element events.
       *
       * ```ts no_run
       * import type { XmlEvent } from 'fino:format/xml';
       *
       * const event: XmlEvent = { type: 'endElement', name: 'root' };
       * event.type;
       * ```
       */
      type: 'endElement';
      /**
       * Element name for the closing tag.
       *
       * With namespaces enabled, this is the local name.
       *
       * ```ts no_run
       * import type { XmlEvent } from 'fino:format/xml';
       *
       * const event: XmlEvent = { type: 'endElement', name: 'root' };
       * event.name;
       * ```
       */
      name: string;
    }
  | {
      /**
       * Discriminator for text events.
       *
       * ```ts no_run
       * import type { XmlEvent } from 'fino:format/xml';
       *
       * const event: XmlEvent = { type: 'text', data: 'hello' };
       * event.type;
       * ```
       */
      type: 'text';
      /**
       * Text data after entity expansion.
       *
       * ```ts no_run
       * import type { XmlEvent } from 'fino:format/xml';
       *
       * const event: XmlEvent = { type: 'text', data: 'hello' };
       * event.data;
       * ```
       */
      data: string;
    }
  | {
      /**
       * Discriminator for CDATA events.
       *
       * ```ts no_run
       * import type { XmlEvent } from 'fino:format/xml';
       *
       * const event: XmlEvent = { type: 'cdata', data: '<raw>' };
       * event.type;
       * ```
       */
      type: 'cdata';
      /**
       * Raw CDATA section content.
       *
       * ```ts no_run
       * import type { XmlEvent } from 'fino:format/xml';
       *
       * const event: XmlEvent = { type: 'cdata', data: '<raw>' };
       * event.data;
       * ```
       */
      data: string;
    }
  | {
      /**
       * Discriminator for comment events.
       *
       * ```ts no_run
       * import type { XmlEvent } from 'fino:format/xml';
       *
       * const event: XmlEvent = { type: 'comment', data: 'note' };
       * event.type;
       * ```
       */
      type: 'comment';
      /**
       * Comment text without XML comment delimiters.
       *
       * ```ts no_run
       * import type { XmlEvent } from 'fino:format/xml';
       *
       * const event: XmlEvent = { type: 'comment', data: 'note' };
       * event.data;
       * ```
       */
      data: string;
    }
  | {
      /**
       * Discriminator for processing-instruction events.
       *
       * ```ts no_run
       * import type { XmlEvent } from 'fino:format/xml';
       *
       * const event: XmlEvent = { type: 'pi', target: 'go', data: 'now' };
       * event.type;
       * ```
       */
      type: 'pi';
      /**
       * Processing instruction target.
       *
       * ```ts no_run
       * import type { XmlEvent } from 'fino:format/xml';
       *
       * const event: XmlEvent = { type: 'pi', target: 'go', data: 'now' };
       * event.target;
       * ```
       */
      target: string;
      /**
       * Processing instruction data after the target.
       *
       * ```ts no_run
       * import type { XmlEvent } from 'fino:format/xml';
       *
       * const event: XmlEvent = { type: 'pi', target: 'go', data: 'now' };
       * event.data;
       * ```
       */
      data: string;
    };
/**
 * Options controlling XML parsing, namespaces, and entity expansion limits.
 *
 * Defaults enable namespaces, preserve text whitespace, reject external
 * entities, cap entity expansion at 1,000,000 characters, and cap nesting
 * depth at 500 elements.
 *
 * ```ts no_run
 * import { parse, type XmlParseOptions } from 'fino:format/xml';
 *
 * const options: XmlParseOptions = { trim: true, maxDepth: 100 };
 * parse('<root> text </root>', options);
 * ```
 */
export interface XmlParseOptions {
  /**
   * Enable XML namespace resolution. Defaults to `true`.
   *
   * When disabled, element names preserve their qualified source names and
   * `prefix` and `namespace` are `null`.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/xml';
   *
   * parse('<x:r xmlns:x="urn:x" />', { namespaces: false }).root.name;
   * ```
   */
  namespaces?: boolean;
  /**
   * Trim text nodes and omit empty text after trimming. Defaults to `false`.
   *
   * CDATA content and comments are not trimmed by this option.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/xml';
   *
   * parse('<root> text </root>', { trim: true }).root.children[0];
   * ```
   */
  trim?: boolean;
  /**
   * Maximum expanded character count from XML entity references.
   *
   * Defaults to `1_000_000`. Lower this for untrusted inputs that should fail
   * quickly on repeated entity expansion.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/xml';
   *
   * parse('<root>&amp;</root>', { maxEntityExpansion: 10 });
   * ```
   */
  maxEntityExpansion?: number;
  /**
   * Maximum nested element depth. Defaults to `500`.
   *
   * Deeply nested documents throw once this limit is exceeded.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/xml';
   *
   * parse('<root><child /></root>', { maxDepth: 10 });
   * ```
   */
  maxDepth?: number;
  /**
   * Optional resolver for external DTD entities.
   *
   * Defaults to `null`, which rejects external entities. A resolver receives
   * the entity's system identifier and returns the replacement text, or `null`
   * to leave the entity undefined — referencing an undefined entity later
   * still throws. Supplying a resolver opts into any filesystem, network, and
   * trust-boundary risks it performs.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/xml';
   *
   * parse('<!DOCTYPE r [<!ENTITY e SYSTEM "safe">]><r>&e;</r>', {
   *   resolveExternalEntities: (systemId) => systemId === 'safe' ? 'ok' : null,
   * });
   * ```
   */
  resolveExternalEntities?: ((systemId: string) => string | null) | null;
}
/**
 * Options controlling XML serialization.
 *
 * Serialization escapes text and attribute values, optionally pretty-prints
 * element children, and emits an XML declaration unless disabled.
 *
 * ```ts no_run
 * import { stringify, parse, type XmlStringifyOptions } from 'fino:format/xml';
 *
 * const options: XmlStringifyOptions = { indent: '  ', xmlDeclaration: true };
 * stringify(parse('<root />'), options);
 * ```
 */
export interface XmlStringifyOptions {
  /**
   * Indentation string for nested elements. Defaults to `""`.
   *
   * An empty string emits compact XML without added newlines between child
   * nodes. A non-empty value inserts newlines around nested children.
   *
   * ```ts no_run
   * import { parse, stringify } from 'fino:format/xml';
   *
   * stringify(parse('<root><child /></root>'), { indent: '  ' });
   * ```
   */
  indent?: string;
  /**
   * Whether to emit the XML declaration. Defaults to `true`.
   *
   * Set to `false` when embedding XML fragments or when a caller provides its
   * own declaration.
   *
   * ```ts no_run
   * import { parse, stringify } from 'fino:format/xml';
   *
   * stringify(parse('<root />'), { xmlDeclaration: false });
   * ```
   */
  xmlDeclaration?: boolean;
}
// ---------------------------------------------------------------------------
// Parse (tree)
// ---------------------------------------------------------------------------
/**
 * Parse XML input into a document tree.
 *
 * Input may be a string or UTF-8 bytes. Well-formedness, namespace resolution,
 * entity expansion limits, and nesting depth are enforced during parsing.
 *
 * ```ts no_run
 * import { parse } from 'fino:format/xml';
 *
 * const doc = parse('<root><child /></root>');
 * ```
 */
export function parse(input: string | Uint8Array, options: XmlParseOptions = {}): XmlDocument {
  return new XmlParser(input, options).parseDocument();
}
// ---------------------------------------------------------------------------
// Parse stream (SAX)
// ---------------------------------------------------------------------------
/**
 * Parse XML bytes into SAX-style events incrementally.
 *
 * Each chunk is appended to an internal window that retains only input not
 * yet consumed; every complete token is parsed exactly once and its events are
 * yielded immediately, so time is linear in the input and memory is bounded by
 * the largest single token rather than the document. Chunks may split tokens,
 * entity references, and multi-byte UTF-8 characters at any byte.
 *
 * Event semantics match `parse()`: the events are a depth-first walk of the
 * tree `parse()` would build, after the prolog. A `text` event carries one
 * whole character-data run between markup and is emitted only once the next
 * `<` arrives, never as fragments split at chunk boundaries. Self-closing
 * elements yield `startElement` then `endElement`. Prolog nodes (XML
 * declaration, comments, doctype, processing instructions before the root)
 * are consumed but not emitted, and comments or processing instructions after
 * the root are validated but not emitted. The `trim`, `namespaces`,
 * `maxDepth`, `maxEntityExpansion`, and `resolveExternalEntities` options
 * apply as in `parse()`.
 *
 * Errors throw as soon as the offending token is complete, with offsets,
 * lines, and columns relative to the whole document; events before the error
 * have already been yielded. Missing root, unclosed elements, and truncated
 * tokens are reported when the source ends. A doctype whose internal subset is
 * split across chunks may be reparsed once more data arrives, so a supplied
 * `resolveExternalEntities` callback can be called more than once for it.
 *
 * ```ts no_run
 * import { parseStream } from 'fino:format/xml';
 *
 * async function* source() {
 *   yield new TextEncoder().encode('<root>');
 *   yield new TextEncoder().encode('<child /></root>');
 * }
 *
 * for await (const event of parseStream(source())) {
 *   console.log(event.type);
 * }
 * ```
 */
export async function* parseStream(
  src: AsyncIterable<Uint8Array>,
  options: XmlParseOptions = {},
): AsyncIterableIterator<XmlEvent> {
  const reader = new XmlEventReader(options);
  for await (const chunk of src) yield* reader.push(chunk);
  yield* reader.end();
}
// ---------------------------------------------------------------------------
// Stringify
// ---------------------------------------------------------------------------
/**
 * Serialize an XML document tree.
 *
 * The serializer emits the document root and ignores `prolog` nodes. Text and
 * attribute values are escaped, CDATA and comments are emitted as stored, and
 * an XML declaration is included unless `xmlDeclaration: false` is set.
 * Serializer output is normalized: it does not preserve source entity spelling,
 * trailing document comments or processing instructions, or namespace
 * declaration attributes removed during namespace resolution.
 *
 * ```ts no_run
 * import { parse, stringify } from 'fino:format/xml';
 *
 * const xml = stringify(parse('<root attr="&amp;">text</root>'), {
 *   xmlDeclaration: false,
 * });
 * ```
 */
export function stringify(doc: XmlDocument, options: XmlStringifyOptions = {}): string {
  const indent = options.indent ?? '';
  let out = '';
  if (options.xmlDeclaration !== false) out = '<?xml version="1.0" encoding="UTF-8"?>\n';
  out += stringifyNode(doc.root, indent, 0);
  return out;
}
function stringifyNode(node: XmlNode, indent: string, depth: number): string {
  const pad = indent.repeat(depth);
  switch (node.type) {
    case 'element':
      return stringifyElement(node, indent, depth);
    case 'text':
      return pad + _escapeText(node.data);
    case 'cdata':
      return `${pad}<![CDATA[${node.data}]]>`;
    case 'comment':
      return `${pad}<!--${node.data}-->`;
    case 'pi':
      return `${pad}<?${node.target}${node.data ? ' ' + node.data : ''}?>`;
    case 'doctype':
      return `${pad}<!DOCTYPE ${node.data}>`;
  }
}
function stringifyElement(el: XmlElement, indent: string, depth: number): string {
  const pad = indent.repeat(depth);
  const nameStr = el.prefix ? `${el.prefix}:${el.name}` : el.name;
  const attrs = Object.entries(el.attributes)
    .map(([k, v]) => ` ${k}="${_escapeAttr(v)}"`)
    .join('');
  if (el.children.length === 0) return `${pad}<${nameStr}${attrs}/>`;
  const childStr = el.children
    .map((c) => stringifyNode(c, indent, depth + 1))
    .join(indent ? '\n' : '');
  const inner = indent ? `\n${childStr}\n${pad}` : childStr;
  return `${pad}<${nameStr}${attrs}>${inner}</${nameStr}>`;
}
function _escapeText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function _escapeAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
}
// ---------------------------------------------------------------------------
// Tree query helpers
// ---------------------------------------------------------------------------
/**
 * Return the first direct child element of `parent` with the given `name`.
 *
 * Only direct element children are inspected (descendants, text, comments, and
 * processing instructions are skipped). Matching compares against each child's
 * `name` property, which is the local name when parsed with namespace
 * resolution enabled. Returns `undefined` when no matching child exists.
 *
 * ```ts no_run
 * import { parse, xmlChild } from 'fino:format/xml';
 *
 * const doc = parse('<root><item id="1" /><item id="2" /></root>');
 * const first = xmlChild(doc.root, 'item'); // id === '1'
 * ```
 */
export function xmlChild(parent: XmlElement, name: string): XmlElement | undefined {
  for (const node of parent.children)
    if (node.type === 'element' && node.name === name) return node;
  return undefined;
}
/**
 * Return all direct child elements of `parent` with the given `name`, in
 * document order.
 *
 * Non-element nodes and nested descendants are ignored. Returns an empty array
 * when no direct child element matches `name`.
 *
 * ```ts no_run
 * import { parse, xmlChildren } from 'fino:format/xml';
 *
 * const doc = parse('<list><entry>a</entry><entry>b</entry></list>');
 * const entries = xmlChildren(doc.root, 'entry'); // length === 2
 * ```
 */
export function xmlChildren(parent: XmlElement, name: string): XmlElement[] {
  return parent.children.filter(
    (node): node is XmlElement => node.type === 'element' && node.name === name,
  );
}
/**
 * Extract the concatenated direct text and CDATA content of the first direct
 * child element of `parent` named `name`.
 *
 * Returns `undefined` when `parent` has no direct child element with `name`.
 * Returns `""` when the matching child element exists but has no direct text
 * or CDATA nodes. Nested child elements within the matched child are skipped.
 *
 * ```ts no_run
 * import { parse, xmlText } from 'fino:format/xml';
 *
 * const doc = parse('<item><key><![CDATA[a&b]]></key><size>42</size></item>');
 * xmlText(doc.root, 'key'); // 'a&b'
 * xmlText(doc.root, 'missing'); // undefined
 * ```
 */
export function xmlText(parent: XmlElement, name: string): string | undefined {
  const el = xmlChild(parent, name);
  if (el === undefined) return undefined;
  let out = '';
  for (const node of el.children)
    if (node.type === 'text' || node.type === 'cdata') out += node.data;
  return out;
}
