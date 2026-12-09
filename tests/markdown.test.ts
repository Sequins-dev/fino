import { describe, it } from 'fino:test/test';
import { parse, renderHtml, renderInlineHtml, stringify } from 'fino:format/markdown';
describe('fino:format/markdown', () => {
  it('renders common markdown blocks and inline spans', (t) => {
    const html = renderHtml(
      `# Title

Use **bold**, *emphasis*, \`code\`, and [docs](https://example.test).

- one
- two

\`\`\`ts
const value = "<safe>";
\`\`\``,
      { headingOffset: 2 },
    );
    t.ok(html.includes('<h3>Title</h3>'), 'renders headings with offset');
    t.ok(
      html.includes(
        'Use <strong>bold</strong>, <em>emphasis</em>, <code>code</code>, and <a href="https://example.test">docs</a>.',
      ),
      'renders inline markdown',
    );
    t.ok(html.includes('<ul>\n<li>one</li>\n<li>two</li>\n</ul>'), 'renders unordered lists');
    t.ok(
      html.includes('<pre><code class="language-ts">const value = &quot;&lt;safe&gt;&quot;'),
      'renders escaped fenced code',
    );
  });
  it('renders inline markdown without wrapping blocks', (t) => {
    t.equal(
      renderInlineHtml('Return the `value` as **HTML**.'),
      'Return the <code>value</code> as <strong>HTML</strong>.',
    );
  });
  it('renders image spans', (t) => {
    t.equal(renderInlineHtml('![fino logo](./logo.svg)'), '<img src="./logo.svg" alt="fino logo">');
  });
  it('renders reference links and autolinks through the scanner parser', (t) => {
    const doc = parse(`See [ResourceBox][box] and https://example.test/docs.

[box]: ./advanced.ts#ResourceBox`);
    const html = renderHtml(doc, {
      resolveLink(href) {
        return href === './advanced.ts#ResourceBox' ? 'advanced.html#advanced.ResourceBox' : href;
      },
    });
    t.ok(
      html.includes('<a href="advanced.html#advanced.ResourceBox">ResourceBox</a>'),
      'renders reference link',
    );
    t.ok(
      html.includes('<a href="https://example.test/docs">https://example.test/docs</a>.'),
      'linkifies bare URL without trailing punctuation',
    );
  });
  it('omits unsafe links and image URLs by default', (t) => {
    t.equal(
      renderInlineHtml('[run](javascript:alert(1))'),
      'run',
      'unsafe link renders as label text',
    );
    t.equal(
      renderInlineHtml('![logo](javascript:alert(1))'),
      'logo',
      'unsafe image renders as alt text',
    );
  });
  it('allows unsafe links only when explicitly requested', (t) => {
    t.equal(
      renderInlineHtml('[run](javascript:alert(1))', { allowUnsafeLinks: true }),
      '<a href="javascript:alert(1)">run</a>',
      'allowUnsafeLinks permits protocol URLs',
    );
    t.equal(
      renderInlineHtml('![logo](javascript:alert(1))', { allowUnsafeLinks: true }),
      '<img src="javascript:alert(1)" alt="logo">',
      'allowUnsafeLinks permits image URLs',
    );
  });
  it('checks resolved links against the safe-link policy', (t) => {
    const html = renderInlineHtml('[docs](/docs)', {
      resolveLink() {
        return 'javascript:alert(1)';
      },
    });
    t.equal(html, 'docs', 'unsafe resolved URL is omitted');
  });
  it('escapes raw HTML by default', (t) => {
    const html = renderHtml('<script>alert(1)<\/script>\n\nRaw <b>HTML</b>.');
    t.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'raw block HTML is escaped');
    t.ok(html.includes('Raw &lt;b&gt;HTML&lt;/b&gt;.'), 'raw inline HTML is escaped');
  });
  it('renders nested lists as nested list items', (t) => {
    const html = renderHtml('- parent\n  - child\n- sibling');
    t.equal(
      html,
      '<ul>\n<li>parent\n<ul>\n<li>child</li>\n</ul>\n</li>\n<li>sibling</li>\n</ul>\n',
      'indented nested markers stay inside their parent list item',
    );
  });
  it('renders escaped punctuation literally', (t) => {
    t.equal(
      renderInlineHtml('Use \\*stars\\*, \\[brackets\\], and \\`ticks\\`.'),
      'Use *stars*, [brackets], and `ticks`.',
      'backslash escapes punctuation that would otherwise start inline spans',
    );
  });
  it('renders malformed links as escaped plain text', (t) => {
    t.equal(
      renderInlineHtml('[docs](https://example.test'),
      '[docs](https://example.test',
      'missing closing paren does not emit an anchor',
    );
    t.equal(
      renderInlineHtml('[docs][missing'),
      '[docs][missing',
      'missing reference close bracket stays plain text',
    );
  });
  it('uses the last duplicate reference definition', (t) => {
    const html = renderHtml('[Docs][ref]\n\n[ref]: /first\n[REF]: /second');
    t.equal(
      html,
      '<p><a href="/second">Docs</a></p>',
      'normalized duplicate references are last-write-wins',
    );
  });
  it('omits unsafe parsed and resolved references by default', (t) => {
    const parsed = renderHtml('[Docs][ref]\n\n[ref]: javascript:alert(1)');
    const resolved = renderHtml('[Docs][ref]\n\n[ref]: /safe', {
      resolveLink() {
        return 'data:text/html,unsafe';
      },
    });
    t.equal(parsed, '<p>Docs</p>', 'unsafe parsed reference renders as label text');
    t.equal(resolved, '<p>Docs</p>', 'unsafe resolved reference renders as label text');
  });
  it('sanitizes default URL handling without enabling unsafe protocols', (t) => {
    t.equal(
      renderInlineHtml('[http](http://example.test)'),
      '<a href="http://example.test">http</a>',
      'http links are allowed',
    );
    t.equal(
      renderInlineHtml('[https](https://example.test)'),
      '<a href="https://example.test">https</a>',
      'https links are allowed',
    );
    t.equal(
      renderInlineHtml('[relative](../guide)'),
      '<a href="../guide">relative</a>',
      'relative links are allowed',
    );
    t.equal(
      renderInlineHtml('[mail](mailto:team@example.test)'),
      'mail',
      'other protocols are omitted by default',
    );
  });
  it('renders CommonMark block constructs', (t) => {
    t.equal(
      renderHtml('> quoted'),
      '<blockquote>\n<p>quoted</p>\n</blockquote>\n',
      'blockquotes render as blockquotes',
    );
    t.equal(renderHtml('Title\n====='), '<h1>Title</h1>\n', 'Setext headings render as headings');
    t.equal(renderHtml('---'), '<hr />\n', 'thematic breaks render as horizontal rules');
  });
  it('renders GFM tables with alignment and inline spans', (t) => {
    const html = renderHtml(
      '| Name | Score | Note |\n| :--- | ---: | :---: |\n| **Ada** | 5 < 7 | `ok` |',
    );
    t.equal(
      html,
      '<table>\n<thead>\n<tr>\n<th align="left">Name</th>\n<th align="right">Score</th>\n<th align="center">Note</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n<td align="left"><strong>Ada</strong></td>\n<td align="right">5 &lt; 7</td>\n<td align="center"><code>ok</code></td>\n</tr>\n</tbody>\n</table>\n',
      'tables render with alignment, escaped cells, and inline markup',
    );
  });
  it('keeps lazy continuation lines inside list items', (t) => {
    t.equal(
      renderHtml('- first\n  continuation\n- second'),
      '<ul>\n<li>first\ncontinuation</li>\n<li>second</li>\n</ul>\n',
    );
  });
  it('follows CommonMark tight and loose list behavior', (t) => {
    t.equal(
      renderHtml('- tight\n- list'),
      '<ul>\n<li>tight</li>\n<li>list</li>\n</ul>\n',
      'tight lists omit paragraph wrappers',
    );
    t.equal(
      renderHtml('- loose\n\n- list'),
      '<ul>\n<li>\n<p>loose</p>\n</li>\n<li>\n<p>list</p>\n</li>\n</ul>\n',
      'loose lists keep paragraph wrappers',
    );
  });
  it('renders focused GFM inline and table extensions', (t) => {
    t.equal(renderInlineHtml('~~done~~'), '<del>done</del>', 'strikethrough renders as del');
    t.equal(
      renderHtml('- [x] shipped\n- [ ] pending'),
      '<ul>\n<li><input type="checkbox" checked="" disabled="" /> shipped</li>\n<li><input type="checkbox" disabled="" /> pending</li>\n</ul>\n',
      'task lists render checkbox markers',
    );
    t.equal(
      renderInlineHtml('https://example.test/docs'),
      '<a href="https://example.test/docs">https://example.test/docs</a>',
      'bare autolinks render as anchors',
    );
    t.equal(
      renderHtml('| a \\| b | c |\n| --- | --- |\n| x | y |'),
      '<table>\n<thead>\n<tr>\n<th>a | b</th>\n<th>c</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n<td>x</td>\n<td>y</td>\n</tr>\n</tbody>\n</table>\n',
      'escaped pipes stay in table cells',
    );
    t.equal(
      renderHtml('- a\n\n| b | c |\n| - | - |'),
      '<ul>\n<li>a</li>\n</ul>\n<table>\n<thead>\n<tr>\n<th>b</th>\n<th>c</th>\n</tr>\n</thead>\n</table>\n',
      'table starts after the list instead of being absorbed',
    );
  });
  it('filters disallowed raw HTML tags even when raw HTML is enabled', (t) => {
    t.equal(renderHtml('<xmp>unsafe</xmp>', { allowRawHtml: true }), '&lt;xmp>unsafe&lt;/xmp>\n');
  });
  it('allows raw HTML only when explicitly requested', (t) => {
    t.equal(renderHtml('<div>\nraw\n</div>', { allowRawHtml: true }), '<div>\nraw\n</div>\n');
  });
});
describe('fino:format/markdown stringify', () => {
  const roundTrips = (
    t: { deepEqual(a: unknown, b: unknown, m?: string): void },
    source: string,
  ) => {
    const doc = parse(source);
    t.deepEqual(parse(stringify(doc)), doc, `round-trips ${JSON.stringify(source.slice(0, 30))}`);
  };

  it('re-parses to an equal tree for every block kind', async (t) => {
    roundTrips(t, '# Title\n\nSetext\n------\n\nPara *one*\ncontinues here.\n\n---\n');
    roundTrips(t, '```ts title="x.ts"\nconst a = 1;\n\n  indented\n```\n\n```\n```\n');
    roundTrips(t, '> quote\n>\n> - nested list\n> - two\n\n<div>\nraw\n</div>\n');
    roundTrips(
      t,
      '| a | b \\| pipe | c |\n| :-- | :-: | --: |\n| 1 | back\\\\slash | `x` |\n| 2 | | 3 |\n',
    );
    roundTrips(t, '- [x] done\n- [ ] todo\n- plain\n  - nested\n    1. deep\n');
    roundTrips(t, '1. first\n\n   second paragraph\n\n2. next\n\n   ```\n   code\n   ```\n');
    roundTrips(t, 'See [docs][d].\n\n[d]: https://example.test/docs\n');
  });

  it('round-trips the repository guides', async (t) => {
    const { DiskFileSystem } = await import('fino:file');
    const fs = new DiskFileSystem();
    const root = new URL('../js/', import.meta.url).pathname;
    for (const name of ['streams.md', 'data.md', 'realm.md', 'getting-started.md']) {
      roundTrips(t, new TextDecoder().decode(await fs.readFile(root + name)));
    }
  });

  it('emits normalized Markdown', (t) => {
    const doc = parse('Title\n=====\n\n* one\n* two\n\n[Ref]: /x');
    doc.nodes.push({ kind: 'paragraph', text: 'Added *later*.' });
    t.equal(stringify(doc), '# Title\n\n- one\n- two\n\nAdded *later*.\n\n[ref]: /x\n');
    t.equal(stringify(parse('- a\n- b'), { bullet: '*' }), '* a\n* b\n');
    t.equal(stringify({ nodes: [], references: {} }), '', 'empty document');
  });

  it('escapes paragraph lines that would start another block', (t) => {
    const lines = [
      '# not a heading',
      '- not a bullet',
      '+ nor this',
      '* nor this',
      '12. not a list',
      '3) nor this',
      '> not a quote',
      '---',
      '```not a fence',
      '<div>not html</div>',
      '[id]: /not-a-reference',
    ];
    for (const line of lines) {
      const doc = { nodes: [{ kind: 'paragraph' as const, text: `intro\n${line}` }] };
      const reparsed = parse(stringify(doc));
      t.equal(reparsed.nodes.length, 1, `${JSON.stringify(line)} stays in the paragraph`);
      t.equal(reparsed.nodes[0]?.kind, 'paragraph');
      const literal = line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      t.equal(
        renderHtml(reparsed),
        `<p>intro\n${literal}</p>`,
        `${JSON.stringify(line)} renders as written`,
      );
      const first = parse(stringify({ nodes: [{ kind: 'paragraph', text: line }] }));
      t.equal(first.nodes[0]?.kind, 'paragraph', `${JSON.stringify(line)} as the first line`);
    }
    for (const underline of ['===', '---', '--- | ---']) {
      const doc = { nodes: [{ kind: 'paragraph' as const, text: `a | b\n${underline}` }] };
      t.equal(
        parse(stringify(doc)).nodes[0]?.kind,
        'paragraph',
        `${underline} is not a setext/table`,
      );
    }
  });

  it('fences code with more backticks than the code contains', (t) => {
    const code = 'before\n```\ninside\n````\nafter';
    const doc = { nodes: [{ kind: 'code' as const, lang: 'md', meta: '', code }] };
    const source = stringify(doc);
    t.ok(source.startsWith('`````md\n'), 'fence longer than the longest backtick run');
    t.deepEqual(parse(source).nodes, doc.nodes, 'code containing fences round-trips');
    roundTrips(t, '````\n```\nnested\n```\n````\n');
  });

  it('accepts a document without references', (t) => {
    t.equal(stringify({ nodes: [{ kind: 'paragraph', text: 'hi' }] }), 'hi\n');
  });

  it('keeps thematic breaks in tight list items from becoming setext underlines', (t) => {
    const source = '- text\n  ***\n- b\n';
    const doc = parse(source);
    t.equal(
      (doc.nodes[0] as { items: { nodes: unknown[] }[] }).items[0]!.nodes.length,
      2,
      'the item holds a paragraph and a break',
    );
    roundTrips(t, source);
    for (const bullet of ['-', '*', '+'] as const) {
      for (const text of [source, '- ***\n- b\n', '1. text\n   ***\n2. b\n']) {
        const tree = parse(text);
        t.deepEqual(
          parse(stringify(tree, { bullet })),
          tree,
          `${JSON.stringify(text)} round-trips with bullet ${bullet}`,
        );
      }
    }
  });

  it('keeps ordered list start numbers', (t) => {
    const doc = parse('3. three\n4. four\n');
    const list = doc.nodes[0];
    t.equal(list?.kind === 'list' ? list.start : undefined, 3, 'start parsed');
    t.equal(stringify(doc), '3. three\n4. four\n', 'start stringified');
    t.ok(renderHtml(doc).startsWith('<ol start="3">'), 'start rendered');
    const one = parse('1. a\n2. b\n').nodes[0];
    t.equal(one?.kind === 'list' && 'start' in one, false, 'no start for lists from 1');
    t.ok(renderHtml('1. a\n').startsWith('<ol>'), 'plain <ol> for lists from 1');
    roundTrips(t, '0. zero\n1. one\n\n- x\n\n7) seven\n');
  });

  it('keeps the deprecated names as aliases', async (t) => {
    const markdown = await import('fino:format/markdown');
    const source = '# Hi\n\n**bold** [x][x]\n\n[x]: /x';
    t.deepEqual(markdown.parseMarkdown(source), parse(source));
    t.equal(markdown.renderMarkdown(source), renderHtml(source));
    t.equal(markdown.renderMarkdownInline('*a*'), renderInlineHtml('*a*'));
  });
});
