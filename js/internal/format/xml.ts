/**
 * internal:format/xml - XML 1.0 + Namespaces parser core for fino:format/xml.
 *
 * `XmlParser` is the recursive-descent tree parser behind `parse()` and the
 * token-at-a-time state machine behind streaming. `XmlEventReader` drives that
 * state machine incrementally over pushed byte chunks: it retains only the
 * unconsumed tail of the input, locates the end of the next complete token
 * with a resumable byte scan, and hands the parser a scanner bounded to that
 * token, so every event is emitted exactly once and no input is reparsed.
 */
import { Scanner, ParseError } from 'fino:parsing/scanner';
import type {
  XmlComment,
  XmlDoctype,
  XmlDocument,
  XmlElement,
  XmlEvent,
  XmlNode,
  XmlParseOptions,
  XmlPI,
} from 'fino:format/xml';
const MAX_ENTITY_EXPANSION = 1e6;
const MAX_DEPTH = 500;
const _PREDEF: Record<string, string> = {
  lt: '<',
  gt: '>',
  amp: '&',
  apos: "'",
  quot: '"',
};
const _NS_XMLNS = 'http://www.w3.org/2000/xmlns/';
const _NS_XML = 'http://www.w3.org/XML/1998/namespace';
const PHASE_PROLOG = 0;
const PHASE_CONTENT = 1;
const PHASE_EPILOG = 2;
type StreamPhase = typeof PHASE_PROLOG | typeof PHASE_CONTENT | typeof PHASE_EPILOG;
/**
 * XML parser over one scanner, or over a sequence of per-token scanners when
 * driven by `XmlEventReader`. Entity, namespace, depth, and phase state persist
 * across scanners.
 */
export class XmlParser {
  #sc: Scanner;
  #opts: XmlParseOptions;
  #phase: StreamPhase = PHASE_PROLOG;
  #prologNodes = 0;
  #open: { rawName: string; name: string }[] = [];
  #entities: Record<string, string> = Object.create(_PREDEF);
  #expandedChars = 0;
  #depth = 0;
  #nsStack: Record<string, string>[] = [
    {
      xml: _NS_XML,
      xmlns: _NS_XMLNS,
    },
  ];
  constructor(src: string | Uint8Array, opts: XmlParseOptions) {
    this.#opts = opts;
    this.#sc = new Scanner(src, {
      encoding: 'utf-8',
      format: 'xml',
    });
  }
  parseDocument(): XmlDocument {
    const prolog: XmlNode[] = [];
    const sc = this.#sc;
    let root: XmlElement | null = null;
    while (!sc.done) {
      sc.skipWhitespace();
      if (sc.done) break;
      if (!sc.match('<')) throw sc.error('expected <');
      const next = sc.peek();
      if (next === '?') {
        const pi = this.#parsePI(prolog.length === 0 && root === null);
        // Skip XML declaration
        if (pi.target.toLowerCase() !== 'xml') prolog.push(pi);
      } else if (next === '!' && sc.peekCode(1) === 45 && sc.peekCode(2) === 45) {
        prolog.push(this.#parseComment());
      } else if (next === '!' && sc.peek(8) === '!DOCTYPE') {
        prolog.push(this.#parseDoctype());
      } else {
        root = this.#parseElement();
        break;
      }
    }
    if (!root) throw sc.error('no root element');
    sc.skipWhitespace();
    if (!sc.done) {
      // Allow comments/PIs after root
      while (!sc.done) {
        sc.skipWhitespace();
        if (sc.done) break;
        if (sc.match('<')) {
          if (sc.peek() === '?' || (sc.peek() === '!' && sc.peekCode(1) === 45)) {
            if (sc.peek() === '?') this.#parsePI();
            else this.#parseComment();
          } else {
            throw sc.error('content after root element');
          }
        } else {
          throw sc.error('content after root element');
        }
      }
    }
    return {
      type: 'document',
      root,
      prolog,
    };
  }
  /** Current streaming phase; selects how the next token is classified. */
  get streamPhase(): StreamPhase {
    return this.#phase;
  }
  /** Point the parser at the scanner bounding the next streamed token. */
  useScanner(sc: Scanner): void {
    this.#sc = sc;
  }
  /**
   * Parse exactly one token from the current scanner and append its events.
   *
   * The scanner is expected to hold one complete token at its start (or the
   * rest of the input at end of stream). Prolog and epilog whitespace,
   * comments, processing instructions, and the doctype are consumed without
   * events, matching the tree parser's prolog handling.
   */
  streamToken(out: XmlEvent[]): void {
    const sc = this.#sc;
    if (this.#phase === PHASE_CONTENT) {
      this.#streamContentToken(out);
      return;
    }
    if (_isXmlSpace(sc.peekCode())) {
      sc.skipWhitespace();
      return;
    }
    if (this.#phase === PHASE_EPILOG) {
      if (!sc.match('<')) throw sc.error('content after root element');
      if (sc.peek() === '?') this.#parsePI();
      else if (sc.peek() === '!' && sc.peekCode(1) === 45) this.#parseComment();
      else throw sc.error('content after root element');
      return;
    }
    if (!sc.match('<')) throw sc.error('expected <');
    const next = sc.peek();
    if (next === '?') {
      const pi = this.#parsePI(this.#prologNodes === 0);
      // The XML declaration is skipped rather than counted as a prolog node.
      if (pi.target.toLowerCase() !== 'xml') this.#prologNodes++;
    } else if (next === '!' && sc.peekCode(1) === 45 && sc.peekCode(2) === 45) {
      this.#parseComment();
      this.#prologNodes++;
    } else if (next === '!' && sc.peek(8) === '!DOCTYPE') {
      this.#parseDoctype();
      this.#prologNodes++;
    } else {
      this.#streamStartTag(out);
    }
  }
  /** Throw the end-of-input error for the current phase, if any. */
  finishStream(): void {
    if (this.#phase === PHASE_PROLOG) throw this.#sc.error('no root element');
    const open = this.#open[this.#open.length - 1];
    if (open !== undefined) throw this.#sc.error(`unclosed element <${open.rawName}>`);
  }
  #streamContentToken(out: XmlEvent[]): void {
    const sc = this.#sc;
    if (!sc.match('<')) {
      const text = this.#parseCharData();
      const data = this.#opts.trim ? text.trim() : text;
      if (data) out.push({ type: 'text', data });
      return;
    }
    const next = sc.peek();
    if (next === '/') {
      sc.eat();
      const closeName = this.#parseEndTagName();
      sc.expect('>');
      const open = this.#open[this.#open.length - 1]!;
      if (closeName !== open.rawName) {
        throw sc.error(`mismatched close tag: expected </${open.rawName}>, got </${closeName}>`);
      }
      if (this.#opts.namespaces !== false && this.#nsStack.length > 1) this.#nsStack.pop();
      this.#open.pop();
      if (this.#open.length === 0) this.#phase = PHASE_EPILOG;
      out.push({ type: 'endElement', name: open.name });
    } else if (next === '!' && sc.peekCode(1) === 91) {
      out.push({ type: 'cdata', data: this.#parseCData() });
    } else if (next === '!' && sc.peekCode(1) === 45) {
      out.push({ type: 'comment', data: this.#parseComment().data });
    } else if (next === '?') {
      const pi = this.#parsePI();
      out.push({ type: 'pi', target: pi.target, data: pi.data });
    } else {
      this.#streamStartTag(out);
    }
  }
  #streamStartTag(out: XmlEvent[]): void {
    const { rawName, name, prefix, ns, attrs, selfClose } = this.#parseStartTag();
    if (this.#open.length + 1 > (this.#opts.maxDepth ?? MAX_DEPTH))
      throw this.#sc.error('element nesting too deep');
    out.push({
      type: 'startElement',
      name,
      prefix: prefix ?? null,
      namespace: ns ?? null,
      attributes: attrs,
    });
    if (!selfClose) {
      this.#open.push({ rawName, name });
      this.#phase = PHASE_CONTENT;
      return;
    }
    out.push({ type: 'endElement', name });
    this.#phase = this.#open.length === 0 ? PHASE_EPILOG : PHASE_CONTENT;
  }
  #parseElement(): XmlElement {
    const { rawName, name, prefix, ns, attrs, selfClose } = this.#parseStartTag();
    if (++this.#depth > (this.#opts.maxDepth ?? MAX_DEPTH))
      throw this.#sc.error('element nesting too deep');
    const children: XmlNode[] = [];
    if (!selfClose) {
      this.#parseChildren(rawName, children);
    }
    this.#depth--;
    return {
      type: 'element',
      name,
      prefix: prefix ?? null,
      namespace: ns ?? null,
      attributes: attrs,
      children,
    };
  }
  #parseStartTag() {
    const sc = this.#sc;
    const useNs = this.#opts.namespaces !== false;
    const name = sc.eatWhile(_isXmlNameTokenChar);
    if (!name) throw sc.error('expected element name');
    this.#validateName(name);
    if (useNs) this.#validateQName(name);
    const attrs: Record<string, string> = {};
    let nsFrame: Record<string, string> | null = null;
    let rawAttrs: Record<string, string> | null = null;
    let rawAttrNames: Set<string> | null = null;
    // Parse attributes
    while (!sc.done) {
      sc.skipWhitespace();
      const ch = sc.peekCode();
      if (ch === 47 || ch === 62) break;
      const aname = sc.eatWhile(_isXmlAttrNameChar);
      if (!aname) break;
      this.#validateName(aname);
      const isXmlns = useNs && (aname === 'xmlns' || aname.startsWith('xmlns:'));
      if (useNs && !isXmlns) this.#validateQName(aname);
      if (rawAttrNames === null) rawAttrNames = new Set();
      if (rawAttrNames.has(aname)) throw sc.error(`duplicate attribute: ${aname}`);
      rawAttrNames.add(aname);
      sc.skipWhitespace();
      sc.expect('=');
      sc.skipWhitespace();
      const qCode = sc.peekCode();
      if (qCode !== 34 && qCode !== 39) throw sc.error('expected quote for attribute value');
      sc.eat();
      const val = this.#parseAttrValue(qCode);
      sc.expect(qCode === 34 ? '"' : "'");
      if (rawAttrs === null) rawAttrs = {};
      rawAttrs[aname] = val;
      if (isXmlns) {
        if (nsFrame === null) nsFrame = {};
        if (aname === 'xmlns') {
          nsFrame[''] = val;
        } else {
          const nsPrefix = aname.slice(6);
          this.#validateNCName(nsPrefix);
          if (val === '') throw sc.error(`prefix undeclaring is not allowed: ${nsPrefix}`);
          nsFrame[nsPrefix] = val;
        }
      }
    }
    const selfClose = sc.eatChar('/');
    sc.expect('>');
    if (useNs && nsFrame !== null) this.#validateNamespaceDeclarations(nsFrame);
    // Build namespace map. Every element with content owns exactly one stack
    // frame (the parent's map, shared, when it declares nothing) so the end
    // tag's pop removes only that element's scope, never an ancestor's.
    const parentNs = this.#nsStack[this.#nsStack.length - 1]!;
    const nsMap = useNs && nsFrame !== null ? { ...parentNs, ...nsFrame } : parentNs;
    if (useNs && !selfClose) this.#nsStack.push(nsMap);
    // Resolve element namespace
    const colonIdx = name.indexOf(':');
    const elemPrefix = colonIdx === -1 ? null : name.slice(0, colonIdx);
    const localName = colonIdx === -1 ? name : name.slice(colonIdx + 1);
    const ns = useNs ? (elemPrefix ? (nsMap[elemPrefix] ?? null) : (nsMap[''] ?? null)) : null;
    if (useNs && elemPrefix) {
      if (elemPrefix === 'xmlns')
        throw sc.error('reserved namespace prefix used as element name: xmlns');
      if (ns === null) throw sc.error(`unbound namespace prefix: ${elemPrefix}`);
    }
    // Resolve attribute namespaces and populate attrs
    if (rawAttrs !== null) {
      let expandedAttrs: Set<string> | null = null;
      for (const aname in rawAttrs) {
        const val = rawAttrs[aname]!;
        if (useNs && (aname === 'xmlns' || aname.startsWith('xmlns:'))) continue;
        if (useNs) {
          const aColon = aname.indexOf(':');
          const attrPrefix = aColon === -1 ? null : aname.slice(0, aColon);
          const attrLocal = aColon === -1 ? aname : aname.slice(aColon + 1);
          const attrNs = attrPrefix ? (nsMap[attrPrefix] ?? null) : null;
          if (attrPrefix) {
            if (attrNs === null) throw sc.error(`unbound namespace prefix: ${attrPrefix}`);
            if (attrPrefix === 'xmlns')
              throw sc.error('reserved namespace prefix used as attribute name: xmlns');
          }
          if (expandedAttrs === null) expandedAttrs = new Set();
          const expandedName = `${attrNs ?? ''}\u0000${attrLocal}`;
          if (expandedAttrs.has(expandedName)) throw sc.error(`duplicate attribute: ${aname}`);
          expandedAttrs.add(expandedName);
        }
        attrs[aname] = val;
      }
    }
    return {
      rawName: name,
      name: useNs ? localName : name,
      prefix: useNs ? elemPrefix : null,
      ns,
      attrs,
      selfClose,
    };
  }
  #parseChildren(parentName: string, children: XmlNode[]): void {
    const sc = this.#sc;
    const useNs = this.#opts.namespaces !== false;
    while (!sc.done) {
      if (!sc.match('<')) {
        const text = this.#parseCharData();
        if (text) {
          const t = this.#opts.trim ? text.trim() : text;
          if (t)
            children.push({
              type: 'text',
              data: t,
            });
        }
        continue;
      }
      const next = sc.peek();
      if (next === '/') {
        sc.eat();
        const closeName = this.#parseEndTagName();
        sc.expect('>');
        if (closeName !== parentName) {
          throw sc.error(`mismatched close tag: expected </${parentName}>, got </${closeName}>`);
        }
        if (useNs && this.#nsStack.length > 1) this.#nsStack.pop();
        return;
      }
      if (next === '!' && sc.peekCode(1) === 91) {
        const cdata = this.#parseCData();
        children.push({
          type: 'cdata',
          data: cdata,
        });
      } else if (next === '!' && sc.peekCode(1) === 45) {
        children.push(this.#parseComment());
      } else if (next === '?') {
        children.push(this.#parsePI());
      } else {
        children.push(this.#parseElement());
      }
    }
    throw sc.error(`unclosed element <${parentName}>`);
  }
  #parseEndTagName(): string {
    const sc = this.#sc;
    const useNs = this.#opts.namespaces !== false;
    const closeName = sc.eatWhile((c) => !_isXmlSpace(c) && c !== 62);
    if (!closeName) throw sc.error('expected element name');
    this.#validateName(closeName);
    if (useNs) {
      this.#validateQName(closeName);
      const [prefix] = _splitName(closeName);
      if (prefix && !(prefix in this.#nsStack[this.#nsStack.length - 1]!)) {
        throw sc.error(`unbound namespace prefix: ${prefix}`);
      }
    }
    sc.skipWhitespace();
    return closeName;
  }
  #parseCharData(): string {
    const sc = this.#sc;
    let s = '';
    while (!sc.done) {
      const span = sc.eatWhile(_isPlainCharData);
      if (span) s = s === '' ? span : s + span;
      if (sc.done) break;
      const c = sc.peekCode();
      if (c === 60) break; // '<'
      if (c === 38) {
        s += this.#parseEntityRef();
        continue;
      }
      if (c === 93) {
        if (sc.peekCode(1) === 93 && sc.peekCode(2) === 62) {
          throw sc.error(']]> not allowed in character data');
        }
        s += sc.eat();
        continue;
      }
      if (!isXmlChar(c)) throw sc.error('invalid XML character in character data');
      s += sc.eat();
    }
    return s;
  }
  #parseAttrValue(qCode: number): string {
    const sc = this.#sc;
    let s = '';
    const pred = qCode === 34 ? _isPlainDoubleAttr : _isPlainSingleAttr;
    while (!sc.done) {
      const span = sc.eatWhile(pred);
      if (span) s = s === '' ? span : s + span;
      if (sc.done) break;
      const c = sc.peekCode();
      if (c === qCode) break;
      if (c === 38) {
        s += this.#parseEntityRef();
        continue;
      }
      if (c === 60) throw sc.error('< not allowed in attribute value');
      if (!isXmlChar(c)) throw sc.error('invalid XML character in attribute value');
      s += sc.eat();
    }
    return s;
  }
  #parseEntityRef(): string {
    const sc = this.#sc;
    sc.expect('&');
    if (sc.eatChar('#')) {
      let hex = false;
      if (sc.eatChar('x')) hex = true;
      const digits = sc.eatWhile((c) =>
        hex
          ? (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102)
          : c >= 48 && c <= 57,
      );
      sc.expect(';');
      if (digits.length === 0) throw sc.error('invalid character reference');
      const cp = parseInt(digits, hex ? 16 : 10);
      if (!isXmlChar(cp)) throw sc.error(`invalid XML character reference: ${digits}`);
      this.#addExpandedChars(1);
      return String.fromCodePoint(cp);
    }
    const name = sc.eatWhile((c) => c !== 59);
    sc.expect(';');
    this.#validateName(name);
    if (name in _PREDEF) return _PREDEF[name]!;
    if (name in this.#entities) {
      const expanded = this.#expandEntity(name, []);
      this.#addExpandedChars(expanded.length);
      return expanded;
    }
    throw sc.error(`undefined entity: &${name};`);
  }
  #expandEntity(name: string, stack: string[]): string {
    if (stack.includes(name)) throw this.#sc.error(`recursive entity reference: ${name}`);
    const value = this.#entities[name];
    if (value === undefined) throw this.#sc.error(`undefined entity: &${name};`);
    return this.#expandEntityText(value, [...stack, name]);
  }
  #expandEntityText(value: string, stack: string[]): string {
    let out = '';
    for (let i = 0; i < value.length; ) {
      const amp = value.indexOf('&', i);
      if (amp === -1) {
        out += value.slice(i);
        break;
      }
      out += value.slice(i, amp);
      const semi = value.indexOf(';', amp + 1);
      if (semi === -1) throw this.#sc.error('unterminated entity reference');
      const ref = value.slice(amp + 1, semi);
      if (ref.startsWith('#')) {
        out += this.#expandCharacterReference(ref.slice(1));
      } else if (ref in _PREDEF) {
        out += _PREDEF[ref]!;
      } else if (ref in this.#entities) {
        const expanded = this.#expandEntity(ref, stack);
        this.#addExpandedChars(expanded.length);
        out += expanded;
      } else {
        throw this.#sc.error(`undefined entity: &${ref};`);
      }
      i = semi + 1;
    }
    return out;
  }
  #expandCharacterReference(body: string): string {
    const hex = body.startsWith('x');
    const digits = hex ? body.slice(1) : body;
    if (digits.length === 0) throw this.#sc.error('invalid character reference');
    const validDigits = hex ? /^[0-9A-Fa-f]+$/.test(digits) : /^[0-9]+$/.test(digits);
    if (!validDigits) throw this.#sc.error('invalid character reference');
    const cp = parseInt(digits, hex ? 16 : 10);
    if (!isXmlChar(cp)) throw this.#sc.error(`invalid XML character reference: ${digits}`);
    this.#addExpandedChars(1);
    return String.fromCodePoint(cp);
  }
  #addExpandedChars(count: number): void {
    this.#expandedChars += count;
    if (this.#expandedChars > (this.#opts.maxEntityExpansion ?? MAX_ENTITY_EXPANSION)) {
      throw this.#sc.error('entity expansion limit exceeded');
    }
  }
  #parseCData(): string {
    const sc = this.#sc;
    sc.match('![CDATA[');
    let s = '';
    while (!sc.done) {
      const span = sc.eatWhile(_isPlainCData);
      if (span) s = s === '' ? span : s + span;
      if (sc.done) break;
      if (sc.match(']]>')) return s;
      s += this.#eatXmlChar('CDATA section');
    }
    throw sc.error('unterminated CDATA section');
  }
  #parseComment(): XmlComment {
    const sc = this.#sc;
    sc.match('!--');
    let s = '';
    while (!sc.done) {
      const span = sc.eatWhile(_isPlainComment);
      if (span) s = s === '' ? span : s + span;
      if (sc.done) break;
      if (sc.match('-->'))
        return {
          type: 'comment',
          data: s,
        };
      if (sc.peekCode() === 45 && sc.peekCode(1) === 45)
        throw sc.error('-- not allowed inside comment');
      s += this.#eatXmlChar('comment');
    }
    throw sc.error('unterminated comment');
  }
  #parsePI(allowXmlDeclaration = false): XmlPI {
    const sc = this.#sc;
    sc.expect('?');
    const target = sc.eatWhile((c) => !_isXmlSpace(c) && c !== 63 && c !== 62);
    if (!target) throw sc.error('expected processing instruction target');
    this.#validateName(target);
    if (this.#opts.namespaces !== false) this.#validateNCName(target);
    if (target.toLowerCase() === 'xml' && !this.#sc.done) {
      if (!allowXmlDeclaration)
        throw sc.error('xml declaration is only allowed at the start of a document');
      // XML declaration: consume it
      let decl = '';
      while (!sc.done && sc.peek() !== '?') decl += this.#eatXmlChar('XML declaration');
      sc.match('?>');
      return {
        type: 'pi',
        target,
        data: decl.trim(),
      };
    }
    sc.skipWhitespace();
    let data = '';
    while (!sc.done && !(sc.peekCode() === 63 && sc.peekCode(1) === 62)) {
      data += this.#eatXmlChar('processing instruction');
    }
    sc.match('?>');
    return {
      type: 'pi',
      target,
      data: data.trim(),
    };
  }
  #eatXmlChar(context: string): string {
    const cp = this.#sc.peekCode();
    if (!isXmlChar(cp)) throw this.#sc.error(`invalid XML character in ${context}`);
    return this.#sc.eat();
  }
  #parseDoctype(): XmlDoctype {
    const sc = this.#sc;
    sc.match('!DOCTYPE');
    sc.skipWhitespace();
    let depth = 0;
    let s = '';
    while (!sc.done) {
      const ch = sc.eat();
      if (ch === '[') depth++;
      if (ch === ']') depth--;
      if (ch === '>' && depth === 0) break;
      s += ch;
      // Parse entity definitions from internal DTD subset
      if (s.endsWith('<!ENTITY')) {
        const entityMark = sc.mark();
        sc.skipWhitespace();
        const ename = sc.eatWhile((c) => !_isXmlSpace(c));
        this.#validateName(ename);
        if (this.#opts.namespaces !== false) this.#validateNCName(ename);
        sc.skipWhitespace();
        if (sc.peek() === '"' || sc.peek() === "'") {
          // Internal entity definition
          const q = sc.eat();
          let val = '';
          while (!sc.done && sc.peek() !== q) val += sc.eat();
          sc.expect(q);
          sc.skipWhitespace();
          sc.expect('>');
          if (!(ename in _PREDEF)) this.#entities[ename] = val;
        } else if (sc.match('SYSTEM') || sc.match('PUBLIC')) {
          // External entity: consume the identifier(s) then reject or resolve
          sc.skipWhitespace();
          let firstId = '';
          if (sc.peek() === '"' || sc.peek() === "'") {
            const q = sc.eat();
            firstId = sc.eatUntil((c) => c === q.charCodeAt(0));
            sc.expect(q);
          }
          // PUBLIC has two identifiers; second is the system ID
          sc.skipWhitespace();
          let systemId = firstId;
          if (sc.peek() === '"' || sc.peek() === "'") {
            const q = sc.eat();
            systemId = sc.eatUntil((c) => c === q.charCodeAt(0));
            sc.expect(q);
          }
          sc.skipWhitespace();
          sc.expect('>');
          const resolver = this.#opts.resolveExternalEntities;
          if (typeof resolver === 'function') {
            const val = resolver(systemId);
            if (val !== null && !(ename in _PREDEF)) this.#entities[ename] = val;
          } else {
            throw sc.error(
              `external entity rejected: ${ename} (set resolveExternalEntities to opt in)`,
              entityMark,
            );
          }
        }
        s += ename;
      }
    }
    return {
      type: 'doctype',
      data: s.trim(),
    };
  }
  #validateName(name: string): void {
    if (!isXmlName(name)) throw this.#sc.error(`invalid XML name: ${name}`);
  }
  #validateNCName(name: string): void {
    if (!isXmlName(name) || name.includes(':')) throw this.#sc.error(`invalid XML name: ${name}`);
  }
  #validateQName(name: string): void {
    const colon = name.indexOf(':');
    if (colon === -1) return;
    if (colon === 0 || colon === name.length - 1 || name.indexOf(':', colon + 1) !== -1) {
      throw this.#sc.error(`invalid QName: ${name}`);
    }
    const localStart = name.codePointAt(colon + 1)!;
    if (!isXmlNameStartChar(localStart)) {
      throw this.#sc.error(`invalid QName: ${name}`);
    }
  }
  #validateNamespaceDeclarations(nsFrame: Record<string, string>): void {
    for (const [prefix, uri] of Object.entries(nsFrame)) {
      if (prefix === 'xml' && uri !== _NS_XML) {
        throw this.#sc.error('reserved namespace prefix xml must use the XML namespace name');
      }
      if (prefix !== 'xml' && uri === _NS_XML) {
        throw this.#sc.error(
          'reserved namespace name for xml cannot be bound to another prefix or default namespace',
        );
      }
      if (prefix === 'xmlns' || uri === _NS_XMLNS) {
        throw this.#sc.error('reserved namespace prefix or name cannot be redeclared: xmlns');
      }
    }
  }
}
function _isXmlNameTokenChar(c: number): boolean {
  return c !== 32 && c !== 9 && c !== 10 && c !== 13 && c !== 47 && c !== 62;
}
function _isXmlAttrNameChar(c: number): boolean {
  return c !== 61 && c !== 32 && c !== 9 && c !== 10 && c !== 13 && c !== 47 && c !== 62;
}
function _isPlainCharData(c: number): boolean {
  return c !== 60 && c !== 38 && c !== 93 && isXmlChar(c);
}
function _isPlainDoubleAttr(c: number): boolean {
  return c !== 34 && c !== 38 && c !== 60 && isXmlChar(c);
}
function _isPlainSingleAttr(c: number): boolean {
  return c !== 39 && c !== 38 && c !== 60 && isXmlChar(c);
}
function _isPlainCData(c: number): boolean {
  return c !== 93 && isXmlChar(c);
}
function _isPlainComment(c: number): boolean {
  return c !== 45 && isXmlChar(c);
}
function _splitName(name: string): [string | null, string] {
  const i = name.indexOf(':');
  if (i === -1) return [null, name];
  return [name.slice(0, i), name.slice(i + 1)];
}
function isXmlName(name: string): boolean {
  const len = name.length;
  if (len === 0) return false;
  let i = 0;
  while (i < len) {
    let cp = name.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < len) {
      const low = name.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (low - 0xdc00);
        i++;
      }
    }
    if (i === 0 || (i === 1 && cp >= 0x10000)) {
      if (!isXmlNameStartChar(cp)) return false;
    } else if (!isXmlNameChar(cp)) {
      return false;
    }
    i++;
  }
  return true;
}
function isXmlNameStartChar(cp: number): boolean {
  return (
    cp === 58 ||
    (cp >= 65 && cp <= 90) ||
    cp === 95 ||
    (cp >= 97 && cp <= 122) ||
    (cp >= 192 && cp <= 214) ||
    (cp >= 216 && cp <= 246) ||
    (cp >= 248 && cp <= 767) ||
    (cp >= 880 && cp <= 893) ||
    (cp >= 895 && cp <= 8191) ||
    (cp >= 8204 && cp <= 8205) ||
    (cp >= 8304 && cp <= 8591) ||
    (cp >= 11264 && cp <= 12271) ||
    (cp >= 12289 && cp <= 55295) ||
    (cp >= 63744 && cp <= 64975) ||
    (cp >= 65008 && cp <= 65533) ||
    (cp >= 65536 && cp <= 983039)
  );
}
function isXmlNameChar(cp: number): boolean {
  return (
    isXmlNameStartChar(cp) ||
    cp === 45 ||
    cp === 46 ||
    (cp >= 48 && cp <= 57) ||
    cp === 183 ||
    (cp >= 768 && cp <= 879) ||
    (cp >= 8255 && cp <= 8256)
  );
}
function isXmlChar(cp: number): boolean {
  return (
    cp === 9 ||
    cp === 10 ||
    cp === 13 ||
    (cp >= 32 && cp <= 55295) ||
    (cp >= 57344 && cp <= 65533) ||
    (cp >= 65536 && cp <= 1114111)
  );
}
function _isXmlSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13;
}
const LT = 60;
const GT = 62;
const QM = 63;
const BANG = 33;
const DASH = 45;
const SLASH = 47;
const LBRACK = 91;
const RBRACK = 93;
const EQ = 61;
const DQUOTE = 34;
const SQUOTE = 39;
const DOCTYPE_OPEN = [LT, BANG, 68, 79, 67, 84, 89, 80, 69]; // "<!DOCTYPE"
/** Token length result meaning the window does not yet hold a complete token. */
const NEED_MORE = -1;
/**
 * Incremental XML event reader over pushed byte chunks.
 *
 * Bytes are appended to a growable window; only the unconsumed tail is
 * retained, so memory is bounded by the largest single token (one tag, text
 * run, comment, CDATA section, or processing instruction) rather than by the
 * document. Each step classifies the token at the head of the window, finds
 * its end with a byte scan that resumes where the previous push stopped, and
 * parses it with a scanner bounded to exactly that token. Text is emitted only
 * once the following \`<\` arrives, so a text event always carries the whole
 * character-data run that \`parse()\` would produce as one text node.
 *
 * Scanners are created with a document \`origin\`, so errors report document
 * offsets, lines, and columns even though consumed input has been discarded.
 *
 * The doctype is the one token whose end cannot be found exactly by a byte
 * scan (its internal subset nests brackets and quoted literals), so it is
 * parsed optimistically once a \`>\` is present and retried only if the parse
 * ran off the end of the buffered input.
 */
export class XmlEventReader {
  #parser: XmlParser;
  #buf: Uint8Array = new Uint8Array(0);
  #start = 0;
  #end = 0;
  #origin: { offset: number; line: number; column: number } = { offset: 0, line: 1, column: 1 };
  // Resumable end-of-token search state for the token at #start.
  #scanned = 0;
  #quote = 0;
  #afterEq = false;
  #depth = 0;
  #approximate = false;
  // Set once a doctype attempt ran off the end despite the literal-aware hint;
  // later attempts then wait only for any further `>`.
  #doctypeRetry = false;
  constructor(options: XmlParseOptions = {}) {
    this.#parser = new XmlParser(new Uint8Array(0), options);
  }
  /** Bytes currently retained: the unconsumed tail of the input. */
  get bufferedBytes(): number {
    return this.#end - this.#start;
  }
  /** Append a chunk and yield every event it completes. */
  *push(chunk: Uint8Array): Generator<XmlEvent, void> {
    this.#append(chunk);
    yield* this.#drain(false);
  }
  /** Signal end of input, yield remaining events, and validate completion. */
  *end(): Generator<XmlEvent, void> {
    yield* this.#drain(true);
    this.#parser.useScanner(this.#scanner(this.#buf.subarray(this.#end, this.#end)));
    this.#parser.finishStream();
  }
  #append(chunk: Uint8Array): void {
    const live = this.#end - this.#start;
    if (this.#end + chunk.length > this.#buf.length) {
      const needed = live + chunk.length;
      // Compact only when the consumed prefix is at least as large as the live
      // tail, so every byte is moved O(1) times amortized; otherwise grow.
      if (needed <= this.#buf.length && this.#start >= live) {
        this.#buf.copyWithin(0, this.#start, this.#end);
      } else {
        const next = new Uint8Array(Math.max(needed, this.#buf.length * 2, 256));
        next.set(this.#buf.subarray(this.#start, this.#end));
        this.#buf = next;
      }
      this.#start = 0;
      this.#end = live;
    }
    this.#buf.set(chunk, this.#end);
    this.#end += chunk.length;
  }
  #scanner(bytes: Uint8Array): Scanner {
    return new Scanner(bytes, { encoding: 'utf-8', format: 'xml', origin: this.#origin });
  }
  *#drain(final: boolean): Generator<XmlEvent, void> {
    const parser = this.#parser;
    const out: XmlEvent[] = [];
    while (this.#end > this.#start) {
      const window = this.#buf.subarray(this.#start, this.#end);
      this.#approximate = false;
      const length = this.#tokenLength(window, final);
      if (length === NEED_MORE) return;
      const sc = this.#scanner(window.subarray(0, length));
      parser.useScanner(sc);
      if (this.#approximate && !final) {
        // A doctype attempt that reached the end of the buffered bytes may
        // have been cut short; wait for another '>' beyond this point.
        try {
          parser.streamToken(out);
        } catch (error) {
          if (!(error instanceof ParseError) || !sc.done) throw error;
          this.#scanned = window.length;
          this.#doctypeRetry = true;
          return;
        }
        if (sc.done) {
          this.#scanned = window.length;
          this.#doctypeRetry = true;
          return;
        }
      } else {
        parser.streamToken(out);
      }
      const used = sc.offset;
      if (used === 0) throw sc.error('internal: streamed token consumed no input');
      this.#origin = { offset: this.#origin.offset + used, line: sc.line, column: sc.column };
      this.#start += used;
      this.#scanned = 0;
      this.#quote = 0;
      this.#afterEq = false;
      this.#depth = 0;
      this.#doctypeRetry = false;
      for (let i = 0; i < out.length; i++) yield out[i]!;
      out.length = 0;
    }
  }
  /**
   * Byte length of the complete token at the head of `b`, or `NEED_MORE`.
   *
   * Classification mirrors `XmlParser.streamToken`'s dispatch for the current
   * phase. With `final` set, an incomplete token extends to the end of input
   * so the parser reports the same end-of-input error as `parse()`.
   */
  #tokenLength(b: Uint8Array, final: boolean): number {
    const n = b.length;
    const phase = this.#parser.streamPhase;
    const incomplete = final ? n : NEED_MORE;
    const c0 = b[0]!;
    if (c0 !== LT) {
      if (phase === PHASE_CONTENT) {
        const lt = b.indexOf(LT, this.#scanned);
        if (lt !== -1) return lt;
        this.#scanned = n;
        return incomplete;
      }
      if (!_isXmlSpace(c0)) return n; // the parser rejects it at this byte
      let i = 1;
      while (i < n && _isXmlSpace(b[i]!)) i++;
      return i;
    }
    if (n < 2) return incomplete;
    const c1 = b[1]!;
    if (c1 === QM) return this.#findSeq(b, 2, QM, GT, -1, final);
    if (phase === PHASE_CONTENT) {
      if (c1 === SLASH) return this.#findSeq(b, 2, GT, -1, -1, final);
      if (c1 === BANG) {
        if (n < 3) return incomplete;
        if (b[2] === LBRACK) return this.#findSeq(b, 3, RBRACK, RBRACK, GT, final);
        if (b[2] === DASH) return this.#commentLength(b, final);
      }
      return this.#startTagLength(b, final);
    }
    if (phase === PHASE_EPILOG) {
      if (c1 !== BANG) return n; // the parser rejects it after '<'
      if (n < 3) return incomplete;
      return b[2] === DASH ? this.#commentLength(b, final) : n;
    }
    if (c1 === BANG) {
      if (n < 4) return incomplete;
      if (b[2] === DASH && b[3] === DASH) return this.#findSeq(b, 4, DASH, DASH, GT, final);
      let i = 2;
      while (i < n && i < DOCTYPE_OPEN.length && b[i] === DOCTYPE_OPEN[i]) i++;
      if (i === DOCTYPE_OPEN.length) return this.#doctypeLength(b, final);
      if (i === n) return incomplete;
    }
    return this.#startTagLength(b, final);
  }
  // `<!-` starts a comment; the parser expects `-->` after `<!--`, or reads
  // from the `!` when the second dash is missing.
  #commentLength(b: Uint8Array, final: boolean): number {
    if (b.length < 4) return final ? b.length : NEED_MORE;
    return this.#findSeq(b, b[3] === DASH ? 4 : 2, DASH, DASH, GT, final);
  }
  /** Find a terminator of up to three bytes (unused slots are -1). */
  #findSeq(
    b: Uint8Array,
    from: number,
    t0: number,
    t1: number,
    t2: number,
    final: boolean,
  ): number {
    const n = b.length;
    const width = t2 !== -1 ? 3 : t1 !== -1 ? 2 : 1;
    let i = Math.max(from, this.#scanned);
    for (;;) {
      i = b.indexOf(t0, i);
      if (i === -1 || i + width > n) break;
      if ((width < 2 || b[i + 1] === t1) && (width < 3 || b[i + 2] === t2)) return i + width;
      i++;
    }
    // Resume next time where a terminator could still begin.
    this.#scanned = Math.max(from, n - width + 1);
    return final ? n : NEED_MORE;
  }
  // A start tag ends at the first `>` outside a quoted attribute value. A
  // quote opens a value only after `=` (and optional whitespace), exactly
  // where the parser reads one.
  #startTagLength(b: Uint8Array, final: boolean): number {
    const n = b.length;
    let quote = this.#quote;
    let afterEq = this.#afterEq;
    for (let i = Math.max(1, this.#scanned); i < n; i++) {
      const c = b[i]!;
      if (quote !== 0) {
        if (c === quote) quote = 0;
      } else if (c === GT) {
        return i + 1;
      } else if (c === EQ) {
        afterEq = true;
      } else if (afterEq && (c === DQUOTE || c === SQUOTE)) {
        quote = c;
        afterEq = false;
      } else if (!_isXmlSpace(c)) {
        afterEq = false;
      }
    }
    this.#scanned = n;
    this.#quote = quote;
    this.#afterEq = afterEq;
    return final ? n : NEED_MORE;
  }
  // A well-formed doctype ends at the first `>` outside quoted literals and
  // the bracketed internal subset. The parser's own scan is not literal-aware
  // everywhere, so the result is only a hint: the parse is attempted against
  // the whole window and retried if it runs off the end.
  #doctypeLength(b: Uint8Array, final: boolean): number {
    const n = b.length;
    const from = Math.max(DOCTYPE_OPEN.length, this.#scanned);
    if (this.#doctypeRetry) {
      this.#scanned = n;
      if (!final && b.indexOf(GT, from) === -1) return NEED_MORE;
      this.#approximate = true;
      return n;
    }
    let quote = this.#quote;
    let depth = this.#depth;
    for (let i = from; i < n; i++) {
      const c = b[i]!;
      if (quote !== 0) {
        if (c === quote) quote = 0;
      } else if (c === DQUOTE || c === SQUOTE) {
        quote = c;
      } else if (c === LBRACK) {
        depth++;
      } else if (c === RBRACK) {
        depth--;
      } else if (c === GT && depth <= 0) {
        this.#approximate = true;
        return n;
      }
    }
    this.#scanned = n;
    this.#quote = quote;
    this.#depth = depth;
    if (!final) return NEED_MORE;
    this.#approximate = true;
    return n;
  }
}
