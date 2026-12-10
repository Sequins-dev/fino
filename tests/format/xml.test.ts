import { describe, it } from 'fino:test/test';
import {
  parse,
  stringify,
  parseStream,
  xmlChild,
  xmlChildren,
  xmlText,
  type XmlDocument,
  type XmlElement,
  type XmlEvent,
  type XmlNode,
  type XmlParseOptions,
} from 'fino:format/xml';
import { XmlEventReader } from 'internal:format/xml';
import { ParseError } from 'fino:parsing/scanner';
import { DiskFileSystem } from 'fino:file';
import { loadCorpus, runCorpus, type CorpusCase } from './_corpus.ts';
describe('fino:format/xml — parse basics', () => {
  it('parses a simple element', (t) => {
    const doc = parse('<root/>');
    t.equal(doc.root.name, 'root');
    t.equal(doc.root.children.length, 0);
  });
  it('parses element with text', (t) => {
    const doc = parse('<root>hello</root>');
    t.equal(doc.root.children.length, 1);
    t.equal(doc.root.children[0]!.type, 'text');
    t.equal(
      (
        doc.root.children[0] as {
          type: 'text';
          data: string;
        }
      ).data,
      'hello',
    );
  });
  it('parses nested elements', (t) => {
    const doc = parse('<root><child/></root>');
    t.equal(doc.root.children.length, 1);
    t.equal(
      (
        doc.root.children[0] as {
          name: string;
        }
      ).name,
      'child',
    );
  });
  it('parses attributes', (t) => {
    const doc = parse('<root id="1" class="x"/>');
    t.equal(doc.root.attributes['id'], '1');
    t.equal(doc.root.attributes['class'], 'x');
  });
  it('parses double and single-quoted attributes', (t) => {
    const doc = parse("<root id='42'/>");
    t.equal(doc.root.attributes['id'], '42');
  });
  it('parses CDATA section', (t) => {
    const doc = parse('<root><![CDATA[<not>xml</not>]]></root>');
    const child = doc.root.children[0]!;
    t.equal(child.type, 'cdata');
    t.equal(
      (
        child as {
          type: 'cdata';
          data: string;
        }
      ).data,
      '<not>xml</not>',
    );
  });
  it('parses comment', (t) => {
    const doc = parse('<root><!-- my comment --></root>');
    const child = doc.root.children[0]!;
    t.equal(child.type, 'comment');
  });
  it('parses processing instruction', (t) => {
    const doc = parse('<root><?php echo 1; ?></root>');
    const child = doc.root.children[0]!;
    t.equal(child.type, 'pi');
    t.equal(
      (
        child as {
          type: 'pi';
          target: string;
        }
      ).target,
      'php',
    );
  });
  it('parses entity references', (t) => {
    const doc = parse('<root>&lt;&gt;&amp;&apos;&quot;</root>');
    const text = (
      doc.root.children[0] as {
        data: string;
      }
    ).data;
    t.equal(text, '<>&\'"');
  });
  it('parses numeric character references', (t) => {
    const doc = parse('<root>&#65;&#x42;</root>');
    const text = (
      doc.root.children[0] as {
        data: string;
      }
    ).data;
    t.equal(text, 'AB');
  });
  it('throws on mismatched tags', (t) => {
    t.throws(() => parse('<a><b></a>'), /mismatched/i);
  });
  it('throws on unclosed element', (t) => {
    t.throws(() => parse('<root>'), /unclosed/i);
  });
  it('throws on undefined entity', (t) => {
    t.throws(() => parse('<root>&undefined;</root>'), /undefined entity/i);
  });
});
describe('fino:format/xml — namespaces', () => {
  it('resolves default namespace', (t) => {
    const doc = parse('<root xmlns="http://example.com"/>');
    t.equal(doc.root.namespace, 'http://example.com');
  });
  it('resolves prefixed namespace', (t) => {
    const doc = parse('<ns:root xmlns:ns="http://example.com"/>');
    t.equal(doc.root.namespace, 'http://example.com');
    t.equal(doc.root.prefix, 'ns');
  });
  it('strips xmlns attributes from element.attributes', (t) => {
    const doc = parse('<root xmlns="http://example.com" id="1"/>');
    t.ok(!('xmlns' in doc.root.attributes));
    t.equal(doc.root.attributes['id'], '1');
  });
  it('keeps ancestor bindings in scope after a child with content closes', (t) => {
    const doc = parse(
      '<ns:root xmlns:ns="urn:a"><ns:child>a</ns:child><plain>b</plain><ns:child>c</ns:child></ns:root>',
    );
    t.equal(doc.root.namespace, 'urn:a', 'root resolves');
    const elements = doc.root.children.filter((c) => c.type === 'element');
    t.deepEqual(
      elements.map((e) => e.namespace),
      ['urn:a', null, 'urn:a'],
      'every child resolves against the root scope',
    );
  });
  it('restores the outer binding after a redeclaring child closes', (t) => {
    const doc = parse(
      '<p:root xmlns:p="urn:outer"><p:inner xmlns:p="urn:inner">x</p:inner><p:after/></p:root>',
    );
    const [inner, after] = doc.root.children.filter((c) => c.type === 'element');
    t.equal(inner!.namespace, 'urn:inner', 'redeclared prefix applies inside');
    t.equal(after!.namespace, 'urn:outer', 'outer binding restored for the next sibling');
  });
  it('drops a child-declared binding once that child closes', (t) => {
    t.throws(
      () => parse('<root><a xmlns:p="urn:p">x</a><p:b/></root>'),
      /unbound namespace prefix: p/,
      'self-closing sibling',
    );
    t.throws(
      () => parse('<root><a xmlns:p="urn:p">x</a><p:b>y</p:b></root>'),
      /unbound namespace prefix: p/,
      'sibling with content',
    );
  });
  it('respects namespaces:false option', (t) => {
    const doc = parse('<ns:root xmlns:ns="http://example.com"/>', { namespaces: false });
    t.equal(doc.root.name, 'ns:root');
    t.equal(doc.root.namespace, null);
  });
  it('rejects invalid XML names even when namespace processing is disabled', (t) => {
    t.throws(() => parse('<1root/>'), /invalid XML name/i);
    t.throws(() => parse('<root 1attr="x"/>'), /invalid XML name/i);
    t.throws(() => parse('<!DOCTYPE root [<!ENTITY 1bad "x">]><root/>'), /invalid XML name/i);
    t.throws(() => parse('<?1bad data?><root/>'), /invalid XML name/i);
    t.doesNotThrow(() => parse('<ns:root ns:attr="x"/>', { namespaces: false }));
  });
  it('rejects malformed QName tokens when namespace processing is enabled', (t) => {
    t.throws(() => parse('<a:b:c xmlns:a="urn:a"/>'), /invalid QName/i);
    t.throws(() => parse('<root a:b:c="x"/>'), /invalid QName/i);
  });
  it('rejects duplicate raw attributes', (t) => {
    t.throws(() => parse('<root a="1" a="2"/>'), /duplicate attribute/i);
  });
  it('rejects unbound namespace prefixes', (t) => {
    t.throws(() => parse('<x:root/>'), /unbound namespace prefix/i);
    t.throws(() => parse('<root x:a="1"/>'), /unbound namespace prefix/i);
  });
  it('rejects reserved namespace misuse', (t) => {
    t.throws(() => parse('<root xmlns:xml="urn:wrong"/>'), /reserved namespace/i);
    t.throws(
      () => parse('<root xmlns:p="http://www.w3.org/XML/1998/namespace"/>'),
      /reserved namespace/i,
    );
    t.throws(() => parse('<root xmlns:xmlns="urn:x"/>'), /reserved namespace/i);
    t.throws(() => parse('<xmlns:root/>'), /reserved namespace/i);
    t.throws(() => parse('<root xmlns:p=""/>'), /prefix undeclaring/i);
  });
  it('rejects duplicate expanded attribute names', (t) => {
    t.throws(
      () => parse('<root xmlns:a="urn:x" xmlns:b="urn:x" a:id="1" b:id="2"/>'),
      /duplicate attribute/i,
    );
  });
  it('keeps namespace duplicate and reserved-prefix behavior covered as matrix evidence', (t) => {
    t.throws(() => parse('<root xmlns:xml="urn:wrong"/>'), /reserved namespace/i);
    t.throws(
      () => parse('<root xmlns:p="http://www.w3.org/XML/1998/namespace"/>'),
      /reserved namespace/i,
    );
    t.throws(
      () => parse('<root xmlns:a="urn:x" xmlns:b="urn:x" a:id="1" b:id="2"/>'),
      /duplicate attribute/i,
    );
  });
  it('accepts supported XML declaration attributes only at the document start', (t) => {
    t.equal(
      parse('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><root/>').root.name,
      'root',
    );
    t.throws(() => parse('<!--lead--><?xml version="1.0"?><root/>'), /xml declaration/i);
    t.throws(() => parse('<root><?xml version="1.0"?></root>'), /xml declaration/i);
    t.throws(() => parse('<root/><?xml version="1.0"?>'), /xml declaration/i);
  });
  it('matches close tags against the full qualified name', (t) => {
    t.throws(() => parse('<a:x xmlns:a="urn:x" xmlns:b="urn:x"></b:x>'), /mismatched close tag/i);
  });
  it('limits self-closing namespace declarations to the empty element itself', (t) => {
    t.throws(
      () => parse('<root><x:empty xmlns:x="urn:x"/><x:next/></root>'),
      /unbound namespace prefix/i,
    );
  });
});
describe('fino:format/xml — character validity', () => {
  it('rejects raw invalid XML characters in text', (t) => {
    t.throws(() => parse('<root>okbad</root>'), /invalid XML character/i);
  });
  it('rejects raw invalid XML characters in attribute values', (t) => {
    t.throws(() => parse('<root attr="okbad"/>'), /invalid XML character/i);
  });
  it('rejects raw invalid XML characters in CDATA', (t) => {
    t.throws(() => parse('<root><![CDATA[okbad]]></root>'), /invalid XML character/i);
  });
  it('rejects raw invalid XML characters in comments', (t) => {
    t.throws(() => parse('<root><!-- okbad --></root>'), /invalid XML character/i);
  });
  it('rejects raw invalid XML characters in processing instruction data', (t) => {
    t.throws(() => parse('<root><?pi okbad?></root>'), /invalid XML character/i);
  });
  it('rejects the CDATA close delimiter in character data', (t) => {
    t.throws(() => parse('<root>not cdata ]]></root>'), /\]\]> not allowed/i);
  });
});
describe('fino:format/xml — security', () => {
  it('rejects external entities by default', (t) => {
    t.throws(
      () => parse('<!DOCTYPE foo [<!ENTITY ext SYSTEM "file:///etc/passwd">]><foo>&ext;</foo>'),
      /external entity rejected/i,
    );
  });
  it('resolveExternalEntities opt-in calls resolver with systemId', (t) => {
    const doc = parse('<!DOCTYPE foo [<!ENTITY ext SYSTEM "file:///data.txt">]><foo>&ext;</foo>', {
      resolveExternalEntities: () => 'resolved-value',
    });
    t.equal(
      (
        doc.root.children[0] as {
          data: string;
        }
      ).data,
      'resolved-value',
    );
  });
  it('rejects PUBLIC external entities by default', (t) => {
    t.throws(
      () =>
        parse(
          '<!DOCTYPE foo [<!ENTITY ext PUBLIC "-//FOO//" "http://attacker.example/">]><foo>&ext;</foo>',
        ),
      /external entity rejected/i,
    );
  });
  it('entity expansion limit prevents excessive expansion', (t) => {
    // Each &a; expands to 50 chars; 3 refs × 50 = 150 > maxEntityExpansion:100
    const entity = 'a'.repeat(50);
    const doctype = `<!DOCTYPE lol [<!ENTITY a "${entity}">]>`;
    t.throws(
      () => parse(`${doctype}<root>&a;&a;&a;</root>`, { maxEntityExpansion: 100 }),
      /limit/i,
    );
  });
  it('expands nested internal entities in text', (t) => {
    const doc = parse('<!DOCTYPE r [<!ENTITY a "A"><!ENTITY b "&a;B">]><r>&b;</r>');
    t.equal(
      (
        doc.root.children[0] as {
          data: string;
        }
      ).data,
      'AB',
    );
  });
  it('expands entity references inside attributes', (t) => {
    const doc = parse('<!DOCTYPE r [<!ENTITY a "A"><!ENTITY b "&a;B">]><r value="&b;"/>');
    t.equal(doc.root.attributes['value'], 'AB');
  });
  it('rejects recursive entity cycles', (t) => {
    t.throws(
      () => parse('<!DOCTYPE r [<!ENTITY a "&b;"><!ENTITY b "&a;">]><r>&a;</r>'),
      /recursive entity/i,
    );
  });
  it('rejects invalid numeric character references', (t) => {
    t.throws(() => parse('<r>&#;</r>'), /invalid character reference/i);
    t.throws(() => parse('<r>&#0;</r>'), /invalid XML character/i);
    t.throws(() => parse('<r>&#xD800;</r>'), /invalid XML character/i);
    t.throws(() => parse('<r>&#x110000;</r>'), /invalid XML character/i);
  });
  it('explicit maxDepth rejects deeply nested input', (t) => {
    t.throws(() => parse('<root><child/></root>', { maxDepth: 1 }), /too deep/i);
  });
});
describe('fino:format/xml — stringify', () => {
  it('serializes a simple document', (t) => {
    const doc = parse('<root id="1"><child>text</child></root>');
    const out = stringify(doc, { xmlDeclaration: false });
    t.ok(out.includes('<root'));
    t.ok(out.includes('id="1"'));
    t.ok(out.includes('<child>'));
    t.ok(out.includes('text'));
    t.ok(out.includes('</root>'));
  });
  it('includes XML declaration by default', (t) => {
    const doc = parse('<root/>');
    const out = stringify(doc);
    t.ok(out.startsWith('<?xml'));
  });
  it('self-closes empty elements', (t) => {
    const doc = parse('<root/>');
    const out = stringify(doc, { xmlDeclaration: false });
    t.ok(out.includes('<root/>'));
  });
  it('escapes special characters in text', (t) => {
    const doc = parse('<root>&lt;hello&gt;</root>');
    const out = stringify(doc, { xmlDeclaration: false });
    t.ok(out.includes('&lt;hello&gt;'));
  });
  it('normalizes entity spelling instead of preserving source text', (t) => {
    const doc = parse('<root>&#60;&lt;&amp;</root>');
    const out = stringify(doc, { xmlDeclaration: false });
    t.equal(out, '<root>&lt;&lt;&amp;</root>');
  });
  it('preserves prefix spelling but does not reconstruct xmlns attributes', (t) => {
    const doc = parse('<ns:root xmlns:ns="urn:test"><ns:child/></ns:root>');
    const out = stringify(doc, { xmlDeclaration: false });
    t.ok(out.includes('<ns:root'));
    t.ok(out.includes('<ns:child/>'));
    t.ok(!out.includes('xmlns:ns='));
  });
});
describe('fino:format/xml — prolog', () => {
  it('skips XML declaration', (t) => {
    const doc = parse('<?xml version="1.0"?><root/>');
    t.equal(doc.root.name, 'root');
  });
  it('handles processing instruction in prolog', (t) => {
    const doc = parse('<?xml-stylesheet type="text/css" href="style.css"?><root/>');
    t.equal(doc.root.name, 'root');
    t.ok(doc.prolog.some((n) => n.type === 'pi'));
  });
  it('retains supported prolog nodes for parse output only', (t) => {
    const doc = parse('<?xml-stylesheet href="style.css"?><!--note--><!DOCTYPE root><root/>');
    t.equal(doc.prolog.length, 3);
    t.equal(doc.prolog[0]!.type, 'pi');
    t.equal(doc.prolog[1]!.type, 'comment');
    t.equal(doc.prolog[2]!.type, 'doctype');
    const out = stringify(doc, { xmlDeclaration: false });
    t.equal(out, '<root/>');
  });
  it('accepts trailing comments and processing instructions without retaining them', (t) => {
    const doc = parse('<root/><!--tail--><?after ok?>');
    t.equal(doc.root.name, 'root');
    t.equal(doc.prolog.length, 0);
    t.equal(stringify(doc, { xmlDeclaration: false }), '<root/>');
  });
});
describe('fino:format/xml — parseStream', () => {
  async function xmlChunks(xml: string, sizes: number[]): Promise<AsyncIterable<Uint8Array>> {
    const enc = new TextEncoder();
    const bytes = enc.encode(xml);
    const parts: Uint8Array[] = [];
    let pos = 0;
    for (const sz of sizes) {
      const end = Math.min(pos + sz, bytes.length);
      if (end > pos) parts.push(bytes.subarray(pos, end));
      pos += sz;
    }
    if (pos < bytes.length) parts.push(bytes.subarray(pos));
    return (async function* () {
      for (const p of parts) yield p;
    })();
  }
  async function collect(
    src: AsyncIterable<Uint8Array>,
    options: Parameters<typeof parseStream>[1] = {},
  ): Promise<XmlEvent[]> {
    const events: XmlEvent[] = [];
    for await (const ev of parseStream(src, options)) events.push(ev);
    return events;
  }
  it('keeps ancestor namespace bindings in scope across child end tags', async (t) => {
    const xml =
      '<ns:root xmlns:ns="urn:a"><ns:child>a</ns:child><plain>b</plain><ns:child>c</ns:child></ns:root>';
    const events = await collect(await xmlChunks(xml, [7, 13, 21]));
    t.deepEqual(
      events.flatMap((e) => (e.type === 'startElement' ? [`${e.name}:${e.namespace}`] : [])),
      ['root:urn:a', 'child:urn:a', 'plain:null', 'child:urn:a'],
      'streamed elements resolve against the root scope',
    );
    t.equal(events.filter((e) => e.type === 'endElement').length, 4, 'all elements closed');
  });
  it('produces correct events for a simple document (one chunk)', async (t) => {
    const xml = '<root id="1"><child>text</child></root>';
    const events = await collect(await xmlChunks(xml, [xml.length]));
    t.equal(events.filter((e) => e.type === 'startElement').length, 2);
    t.equal(events.filter((e) => e.type === 'endElement').length, 2);
    t.equal(events.filter((e) => e.type === 'text').length, 1);
    t.equal(
      (
        events[0] as {
          name: string;
        }
      ).name,
      'root',
    );
    t.equal(
      (
        events[0] as {
          attributes: Record<string, string>;
        }
      ).attributes['id'],
      '1',
    );
  });
  it('produces same event sequence when split mid-tag-name', async (t) => {
    const xml = '<root><child>hello</child></root>';
    for (const splitAt of [4, 7, 13, 20]) {
      const events = await collect(await xmlChunks(xml, [splitAt]));
      t.equal(events[0]!.type, 'startElement', `split@${splitAt}`);
      t.equal(
        (
          events[0] as {
            name: string;
          }
        ).name,
        'root',
        `split@${splitAt}`,
      );
      t.equal(events.filter((e) => e.type === 'startElement').length, 2, `split@${splitAt}`);
    }
  });
  it('handles CDATA split across chunk boundary', async (t) => {
    const xml = '<root><![CDATA[hello world]]></root>';
    const events = await collect(await xmlChunks(xml, [10, xml.length - 10]));
    const cdata = events.find((e) => e.type === 'cdata') as
      | {
          type: 'cdata';
          data: string;
        }
      | undefined;
    t.ok(cdata, 'cdata event present');
    t.equal(cdata!.data, 'hello world');
  });
  it('produces correct events for multi-element document across chunks', async (t) => {
    const xml = '<items><item id="1">a</item><item id="2">b</item></items>';
    const events = await collect(await xmlChunks(xml, [8, 20, xml.length - 28]));
    const starts = events.filter((e) => e.type === 'startElement') as Array<{
      name: string;
    }>;
    t.equal(starts.length, 3);
    t.equal(starts[0]!.name, 'items');
    t.equal(starts[1]!.name, 'item');
    t.equal(starts[2]!.name, 'item');
    t.equal(events.filter((e) => e.type === 'text').length, 2);
  });
  it('handles split inside attribute value', async (t) => {
    const xml = '<root attr="long-value-here"/>';
    const events = await collect(await xmlChunks(xml, [15, xml.length - 15]));
    t.equal(events[0]!.type, 'startElement');
    t.equal(
      (
        events[0] as {
          attributes: Record<string, string>;
        }
      ).attributes['attr'],
      'long-value-here',
    );
  });
  it('throws on malformed XML (mismatched tags) after all chunks', async (t) => {
    const xml = '<root><a></b></root>';
    let threw = false;
    try {
      await collect(await xmlChunks(xml, [8, xml.length - 8]));
    } catch {
      threw = true;
    }
    t.ok(threw, 'malformed XML should throw');
  });
  it('does not emit partial events until a complete document can be reparsed', async (t) => {
    const src = await xmlChunks('<root><child/></root>', [6, 8, 7]);
    const events = await collect(src);
    t.equal(events.map((e) => e.type).join(','), 'startElement,startElement,endElement,endElement');
  });
});
const XML_FIXTURES_DIR = new URL('../fixtures/xml', import.meta.url).pathname;
const xmlCorpus = await loadCorpus(XML_FIXTURES_DIR);
describe('fino:format/xml — conformance (xmlconf)', () => {
  runCorpus(xmlCorpus, it, (c, t) => {
    if (c.expected === 'parse-err') {
      t.throws(() => parse(c.input));
      return;
    }
    const doc = parse(c.input);
    t.ok(doc.root !== undefined, 'parse produced a document');
  });
});
describe('fino:format/xml — round-trip (corpus)', () => {
  runCorpus(xmlCorpus, it, (c, t) => {
    if (c.expected === 'parse-err') return;
    const first = parse(c.input);
    const serialized = stringify(first, { xmlDeclaration: false });
    if (first.root.prefix) {
      t.ok(serialized.includes(`<${first.root.prefix}:${first.root.name}`), c.id);
      return;
    }
    const second = parse(serialized);
    t.equal(second.root.name, first.root.name, c.id);
  });
});
describe('fino:format/xml — security fixtures', () => {
  const DEC = new TextDecoder();
  it('large-entity-bomb: expansion accumulator limit fires', async (t) => {
    const f = new DiskFileSystem();
    const file = await f.open(XML_FIXTURES_DIR + '/security/billion_laughs.xml', 'r');
    const bytes = await file.bytes();
    await file.close();
    // 500-char entity × 100 refs = 50K chars > limit of 10K
    t.throws(() => parse(bytes, { maxEntityExpansion: 1e4 }), /limit/i);
  });
  it('quadratic-blowup: entity expansion limit fires', async (t) => {
    const f = new DiskFileSystem();
    const file = await f.open(XML_FIXTURES_DIR + '/security/quadratic_blowup.xml', 'r');
    const bytes = await file.bytes();
    await file.close();
    t.throws(() => parse(bytes, { maxEntityExpansion: 1e5 }), /limit/i);
  });
  it('xxe-file: external entity rejected by default', async (t) => {
    const f = new DiskFileSystem();
    const file = await f.open(XML_FIXTURES_DIR + '/security/xxe_file.xml', 'r');
    const bytes = await file.bytes();
    await file.close();
    t.throws(() => parse(bytes), /external entity rejected/i);
  });
  it('xxe-http: external entity rejected by default', async (t) => {
    const f = new DiskFileSystem();
    const file = await f.open(XML_FIXTURES_DIR + '/security/xxe_http.xml', 'r');
    const bytes = await file.bytes();
    await file.close();
    t.throws(() => parse(bytes), /external entity rejected/i);
  });
  it('deep-nesting: depth limit fires', async (t) => {
    const f = new DiskFileSystem();
    const file = await f.open(XML_FIXTURES_DIR + '/security/deep_nesting.xml', 'r');
    const bytes = await file.bytes();
    await file.close();
    t.throws(() => parse(bytes), /too deep/i);
  });
});
describe('fino:format/xml — parseStream incremental equivalence', () => {
  const enc = new TextEncoder();
  // Depth-first event walk of the tree parse() builds: the contract
  // parseStream() must reproduce regardless of chunking.
  function treeEvents(doc: XmlDocument): XmlEvent[] {
    const out: XmlEvent[] = [];
    const walk = (node: XmlNode): void => {
      switch (node.type) {
        case 'element':
          out.push({
            type: 'startElement',
            name: node.name,
            prefix: node.prefix,
            namespace: node.namespace,
            attributes: node.attributes,
          });
          for (const child of node.children) walk(child);
          out.push({ type: 'endElement', name: node.name });
          return;
        case 'pi':
          out.push({ type: 'pi', target: node.target, data: node.data });
          return;
        case 'doctype':
          return;
        default:
          out.push({ type: node.type, data: node.data });
      }
    };
    walk(doc.root);
    return out;
  }
  function chunked(bytes: Uint8Array, cuts: number[]): AsyncIterable<Uint8Array> {
    return (async function* () {
      let pos = 0;
      for (const cut of [...cuts, bytes.length]) {
        // Copy so the parser cannot rely on the caller keeping chunks alive.
        if (cut > pos) yield bytes.slice(pos, cut);
        pos = cut;
      }
    })();
  }
  function bytewise(bytes: Uint8Array): AsyncIterable<Uint8Array> {
    return chunked(
      bytes,
      Array.from({ length: bytes.length }, (_, i) => i),
    );
  }
  async function collect(
    src: AsyncIterable<Uint8Array>,
    options: XmlParseOptions = {},
  ): Promise<XmlEvent[]> {
    const events: XmlEvent[] = [];
    for await (const ev of parseStream(src, options)) events.push(ev);
    return events;
  }
  async function rejects(src: AsyncIterable<Uint8Array>): Promise<boolean> {
    try {
      await collect(src);
    } catch (error) {
      if (error instanceof ParseError) return true;
      throw error;
    }
    return false;
  }
  const DOCS: Record<string, string> = {
    'mid-tag and attributes': '<root a="1" b=\'two\'><child x="y"/></root>',
    'quoted > and = in attribute values': '<r a="x>y" b = \'=>"\'><c d="<!---->"/></r>'.replace(
      '<!---->',
      '--&gt;',
    ),
    'mid-entity': '<r a="&amp;&#x41;&lt;">x&amp;y&#65;&#x1F600;z&quot;</r>',
    'internal DTD entity': '<!DOCTYPE r [<!ENTITY who "wor&#108;d">]><r>hello &who;!</r>',
    'mid-CDATA': '<r><![CDATA[a]b]]c<x>&amp;]]></r>',
    'mid-comment': '<r><!-- a - b --><!----></r>',
    'mid-text across many chunks': '<r>the quick brown fox jumps over the lazy dog</r>',
    'processing instructions': '<?xml version="1.0"?><?pre a?><r><?go now ?>t<?x?></r>',
    'multibyte UTF-8': '<r ä="é">naïve 😀 日本語<ü/></r>',
    namespaces:
      '<ns:root xmlns:ns="urn:a" xmlns="urn:d"><ns:c ns:at="1">a</ns:c><plain>b</plain></ns:root>',
    'prolog and epilog':
      '<?xml version="1.0"?>\n<!-- lead -->\n<!DOCTYPE r>\n<r>\n  <a/>\n</r>\n<!-- tail --><?after ok?>\n',
    // The parser counts the quoted '[' as subset depth, so the first '>' is not
    // the end; streaming must retry instead of truncating the doctype.
    'doctype the literal-aware end hint misjudges': '<!DOCTYPE r SYSTEM "["> ]><r>x</r>',
    'mixed content': '<r>a<b>c</b>d<e/>f<!--g-->h<![CDATA[i]]>j</r>',
    'CRLF whitespace': '<r>\r\n  <a x="1"\r\n  />\r\n</r>\r\n',
    'carriage returns after names and between attributes':
      '<!DOCTYPE r [<!ENTITY\re\r"v">]><r\r\n x="1"\ry="&e;"\r\n><?go\r\nnow?><a\r/></r\r\n>',
  };
  for (const [name, xml] of Object.entries(DOCS)) {
    it(`matches parse() one byte at a time: ${name}`, async (t) => {
      const bytes = enc.encode(xml);
      const expected = treeEvents(parse(bytes));
      t.deepEqual(await collect(bytewise(bytes)), expected);
    });
    it(`matches parse() at every two-chunk split: ${name}`, async (t) => {
      const bytes = enc.encode(xml);
      const expected = treeEvents(parse(bytes));
      for (let cut = 1; cut < bytes.length; cut++) {
        t.deepEqual(await collect(chunked(bytes, [cut])), expected, `split at ${cut}`);
      }
    });
  }
  it('emits exactly one whole text event per character-data run', async (t) => {
    const events = await collect(bytewise(enc.encode('<r>hello world</r>')));
    t.deepEqual(events, [
      { type: 'startElement', name: 'r', prefix: null, namespace: null, attributes: {} },
      { type: 'text', data: 'hello world' },
      { type: 'endElement', name: 'r' },
    ]);
  });
  it('applies trim like parse()', async (t) => {
    const xml = enc.encode('<r>\n  <a> x </a>\n  <b/>\n</r>');
    const expected = treeEvents(parse(xml, { trim: true }));
    t.deepEqual(await collect(bytewise(xml), { trim: true }), expected);
    t.equal(expected.filter((e) => e.type === 'text').length, 1, 'whitespace runs dropped');
  });
  it('matches parse() on every valid xmlconf corpus document fed one byte at a time', async (t) => {
    for (const c of xmlCorpus) {
      if (c.expected === 'parse-err' || c.skip) continue;
      t.deepEqual(await collect(bytewise(c.input)), treeEvents(parse(c.input)), c.id);
    }
  });
  it('rejects every invalid xmlconf corpus document fed one byte at a time', async (t) => {
    for (const c of xmlCorpus) {
      if (c.expected !== 'parse-err' || c.skip) continue;
      t.ok(await rejects(bytewise(c.input)), c.id);
    }
  });
});
describe('fino:format/xml — whitespace after names', () => {
  // XML S is space, tab, CR, and LF; CR must end a name like the others.
  it('accepts CR and CRLF after element names and between attributes', (t) => {
    const doc = parse('<a\r\n x="1"\ry="2"\r\n><b\r/><c\t\rz="3"\r></c\r\n></a\r>');
    t.equal(doc.root.name, 'a');
    t.deepEqual(doc.root.attributes, { x: '1', y: '2' });
    const [b, c] = doc.root.children as XmlElement[];
    t.equal(b!.name, 'b');
    t.equal(c!.name, 'c');
    t.deepEqual(c!.attributes, { z: '3' });
  });
  it('accepts CR after processing-instruction targets and DTD entity names', (t) => {
    const doc = parse('<!DOCTYPE r [<!ENTITY\re\r"v">]><r>&e;<?go\r\nnow?></r>');
    t.deepEqual(doc.root.children, [
      { type: 'text', data: 'v' },
      { type: 'pi', target: 'go', data: 'now' },
    ]);
  });
  it('streams CRLF inside tags identically when split between CR and LF', async (t) => {
    const xml = '<a\r\n x="1"\r\n><b\r\n/></a\r\n>';
    const bytes = new TextEncoder().encode(xml);
    const expected: XmlEvent[] = [
      { type: 'startElement', name: 'a', prefix: null, namespace: null, attributes: { x: '1' } },
      { type: 'startElement', name: 'b', prefix: null, namespace: null, attributes: {} },
      { type: 'endElement', name: 'b' },
      { type: 'endElement', name: 'a' },
    ];
    for (let cut = 0; cut < bytes.length; cut++) {
      if (bytes[cut] !== 13) continue;
      const src = (async function* () {
        yield bytes.slice(0, cut + 1);
        yield bytes.slice(cut + 1);
      })();
      const events: XmlEvent[] = [];
      for await (const ev of parseStream(src)) events.push(ev);
      t.deepEqual(events, expected, `split after CR at ${cut}`);
    }
  });
});
describe('fino:format/xml — parseStream incremental emission and memory', () => {
  const enc = new TextEncoder();
  function drain(gen: Iterable<XmlEvent>): string[] {
    return Array.from(gen, (e) =>
      e.type === 'startElement' || e.type === 'endElement' ? `${e.type}:${e.name}` : e.type,
    );
  }
  it('yields events as soon as their tokens complete and holds back unterminated text', (t) => {
    const reader = new XmlEventReader();
    t.deepEqual(drain(reader.push(enc.encode('<root><a/>par'))), [
      'startElement:root',
      'startElement:a',
      'endElement:a',
    ]);
    t.equal(reader.bufferedBytes, 3, 'only the pending text run is retained');
    t.deepEqual(drain(reader.push(enc.encode('tial'))), [], 'text waits for the next markup');
    t.deepEqual(drain(reader.push(enc.encode('<'))), ['text']);
    t.deepEqual(drain(reader.push(enc.encode('/root>'))), ['endElement:root']);
    t.equal(reader.bufferedBytes, 0);
    t.deepEqual(drain(reader.end()), []);
  });
  it('parses a large document linearly with retained bytes bounded by the largest token', (t) => {
    const item = '<item id="0000">some text &amp; more</item>\n';
    const count = 20_000;
    const xml = enc.encode(`<items>\n${item.repeat(count)}</items>`);
    const largestToken = 'some text &amp; more'.length;
    for (const size of [1, 7, 4096]) {
      const reader = new XmlEventReader();
      let maxBuffered = 0;
      let events = 0;
      for (let pos = 0; pos < xml.length; pos += size) {
        for (const _ of reader.push(xml.subarray(pos, pos + size))) events++;
        maxBuffered = Math.max(maxBuffered, reader.bufferedBytes);
      }
      for (const _ of reader.end()) events++;
      // start/text/end plus a newline text per item, the root pair, and the
      // newline after the root start tag.
      t.equal(events, count * 4 + 3, `event count with ${size}-byte chunks`);
      t.ok(
        maxBuffered < largestToken + size,
        `retained ${maxBuffered} bytes with ${size}-byte chunks (largest token ${largestToken})`,
      );
    }
  });
  it('retains a long text run only until it completes, then releases it', (t) => {
    const reader = new XmlEventReader();
    drain(reader.push(enc.encode('<r>')));
    const run = 'x'.repeat(100_000);
    for (let i = 0; i < run.length; i += 1000)
      drain(reader.push(enc.encode(run.slice(i, i + 1000))));
    t.equal(reader.bufferedBytes, run.length);
    t.deepEqual(drain(reader.push(enc.encode('</r>'))), ['text', 'endElement:r']);
    t.equal(reader.bufferedBytes, 0);
  });
  it('calls the external entity resolver once rather than once per chunk', async (t) => {
    let calls = 0;
    const xml = enc.encode(
      `<!DOCTYPE r [<!ENTITY e SYSTEM "safe">]><r>${'<a>&e;</a>'.repeat(50)}</r>`,
    );
    const src = (async function* () {
      for (let i = 0; i < xml.length; i += 3) yield xml.slice(i, i + 3);
    })();
    let texts = 0;
    for await (const ev of parseStream(src, {
      resolveExternalEntities: () => {
        calls++;
        return 'ok';
      },
    })) {
      if (ev.type === 'text' && ev.data === 'ok') texts++;
    }
    t.equal(texts, 50);
    t.equal(calls, 1, 'the prolog is parsed once, not reparsed for every chunk');
  });
});
describe('fino:format/xml — parseStream errors', () => {
  const enc = new TextEncoder();
  function bytewise(bytes: Uint8Array): AsyncIterable<Uint8Array> {
    return (async function* () {
      for (let i = 0; i < bytes.length; i++) yield bytes.slice(i, i + 1);
    })();
  }
  async function streamError(
    src: AsyncIterable<Uint8Array>,
    options: XmlParseOptions = {},
    seen: XmlEvent[] = [],
  ): Promise<ParseError> {
    try {
      for await (const ev of parseStream(src, options)) seen.push(ev);
    } catch (error) {
      if (error instanceof ParseError) return error;
      throw error;
    }
    throw new Error('expected parseStream to throw');
  }
  function parseError(input: string, options: XmlParseOptions = {}): ParseError {
    try {
      parse(input, options);
    } catch (error) {
      if (error instanceof ParseError) return error;
      throw error;
    }
    throw new Error('expected parse to throw');
  }
  const BAD: Record<string, [string, RegExp, XmlParseOptions?]> = {
    'mismatched close tag on a later line': [
      '<?xml version="1.0"?>\n<root>\n  <a>text</b>\n</root>',
      /mismatched close tag/,
    ],
    'undefined entity mid-text': ['<r>\n  ok &nope; more</r>', /undefined entity/],
    'invalid character in comment': ['<r><!-- \u0001 --></r>', /invalid XML character/],
    'duplicate attribute': ['<r>\n<a x="1"\n x="2"/></r>', /duplicate attribute/],
    'unbound prefix': ['<r>\n  <p:x/></r>', /unbound namespace prefix/],
    'content after root': ['<r/>\n  <again/>', /content after root/],
    'text after root': ['<r/>\ntrailing', /content after root/],
    'unclosed root at end of input': ['<r>\n  <a>text</a>', /unclosed element <r>/],
    'unterminated CDATA at end of input': ['<r><![CDATA[ab', /unterminated CDATA/],
    'no root element': ['<?xml version="1.0"?>\n<!-- only -->\n', /no root element/],
    'non-markup before root': ['  x<r/>', /expected </],
    'nesting depth': ['<a><b><c><d/></c></b></a>', /too deep/, { maxDepth: 3 }],
    'multibyte text before error': ['<r>日本語\n😀</q></r>', /mismatched close tag/],
  };
  for (const [name, [xml, pattern, options]] of Object.entries(BAD)) {
    it(`reports the same error and position as parse(): ${name}`, async (t) => {
      const expected = parseError(xml, options);
      t.match(expected.message, pattern);
      const actual = await streamError(bytewise(enc.encode(xml)), options);
      t.equal(actual.message, expected.message);
      t.equal(actual.offset, expected.offset, 'offset');
      t.equal(actual.line, expected.line, 'line');
      t.equal(actual.column, expected.column, 'column');
      const oneChunk = await streamError(
        (async function* () {
          yield enc.encode(xml);
        })(),
        options,
      );
      t.equal(oneChunk.message, expected.message, 'single chunk');
    });
  }
  it('renders the error with the document line number and the offending token', async (t) => {
    const xml = '<root>\n  <a>text</b>\n</root>';
    const error = await streamError(bytewise(enc.encode(xml)));
    const expected = parseError(xml);
    const rendered = error.render();
    t.ok(rendered.includes(`line 2, column ${expected.column}`), rendered);
    t.ok(rendered.includes('2 | </b>'), rendered);
    t.ok(
      rendered.includes('|     ^ mismatched close tag'),
      'caret follows the tail-relative column',
    );
  });
  it('yields events preceding the error before throwing', async (t) => {
    const seen: XmlEvent[] = [];
    await streamError(bytewise(enc.encode('<r><a>x</a></b>')), {}, seen);
    t.deepEqual(
      seen.map((e) => e.type),
      ['startElement', 'startElement', 'text', 'endElement'],
    );
  });
});
describe('fino:format/xml — tree query helpers', () => {
  it('finds direct children and extracts text/CDATA content via xmlChild, xmlChildren, and xmlText', (t) => {
    const doc = parse(
      '<root><!-- comment -->leading' +
        '<item id="1"><name>first</name><nested><item id="deep"/></nested></item>' +
        '<item id="2"><name>a<![CDATA[&b]]>c</name><empty/></item>' +
        '<mixed>pre<span>ignored</span>post</mixed>' +
        '</root>',
    );
    const first = xmlChild(doc.root, 'item');
    t.equal(first?.attributes.id, '1', 'xmlChild returns the first direct matching element');
    t.equal(xmlChild(doc.root, 'missing'), undefined, 'xmlChild returns undefined when absent');
    t.equal(
      xmlChild(doc.root, 'name'),
      undefined,
      'xmlChild does not descend into nested elements',
    );

    const items = xmlChildren(doc.root, 'item');
    t.deepEqual(
      items.map((el) => el.attributes.id),
      ['1', '2'],
      'xmlChildren returns only direct matching elements in document order',
    );
    t.deepEqual(
      xmlChildren(doc.root, 'missing'),
      [],
      'xmlChildren returns empty array when absent',
    );

    t.equal(xmlText(items[0]!, 'name'), 'first', 'xmlText extracts plain text');
    t.equal(xmlText(items[1]!, 'name'), 'a&bc', 'xmlText concatenates adjacent text and CDATA');
    t.equal(xmlText(items[1]!, 'empty'), '', 'xmlText returns empty string for an empty child');
    t.equal(xmlText(items[1]!, 'missing'), undefined, 'xmlText returns undefined when absent');
    t.equal(
      xmlText(doc.root, 'mixed'),
      'prepost',
      'xmlText skips nested elements inside the matched child',
    );
  });
});
