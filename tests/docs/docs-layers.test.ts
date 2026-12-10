import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { sqliteAvailable } from 'fino:database/sqlite';
import { DocBlockModel, ModuleDocModel, type ApiDoc, type ModuleDoc } from 'internal:docs/extract';
import {
  highlightSpans,
  parseHighlightSpans,
  renderHighlightedTypeScript,
  shouldHighlightLanguage,
  tokenClass,
} from 'internal:docs/highlight';
import { ApiDocModel, SidebarNode } from 'internal:docs/render';
import { DocsIndexStore, toFtsQuery } from 'internal:docs';

const fs = new DiskFileSystem();

function sampleApi(): ApiDoc {
  const modA: ModuleDoc = {
    id: 'module:alpha',
    path: 'src/alpha.ts',
    name: 'alpha',
    sourceModule: 'alpha',
    outputPath: 'alpha',
    doc: {
      text: 'Alpha utilities for testing.\n\nSecond paragraph.',
      tags: [],
      blocks: [{ kind: 'paragraph', text: 'Alpha utilities for testing.' }],
    },
    exports: [
      {
        id: 'alpha.Widget',
        name: 'Widget',
        kind: 'class',
        signature: 'class Widget {',
        signatures: ['class Widget {'],
        aliases: ['W'],
        doc: {
          text: 'Core widget container.',
          tags: [],
          blocks: [{ kind: 'paragraph', text: 'Core widget container.' }],
        },
        location: { line: 5, column: 1 },
        members: [
          {
            id: 'alpha.Widget.render',
            name: 'render',
            kind: 'method',
            signature: 'render(): string',
            signatures: ['render(): string'],
            aliases: [],
            doc: {
              text: 'Render widget markup.',
              tags: [],
              blocks: [{ kind: 'paragraph', text: 'Render widget markup.' }],
            },
            location: { line: 10, column: 3 },
          },
        ],
      },
      {
        id: 'alpha.createWidget',
        name: 'createWidget',
        kind: 'function',
        signature: 'function createWidget(name: string): Widget',
        signatures: ['function createWidget(name: string): Widget'],
        aliases: [],
        doc: {
          text: 'Factory for Widget.',
          tags: [],
          blocks: [{ kind: 'paragraph', text: 'Factory for Widget.' }],
        },
        location: { line: 20, column: 1 },
        members: [],
      },
    ],
  };

  const modB: ModuleDoc = {
    id: 'module:beta',
    path: 'src/beta.ts',
    name: 'beta',
    sourceModule: 'beta',
    outputPath: 'beta',
    doc: { text: 'Beta module.', tags: [], blocks: [] },
    exports: [
      {
        id: 'beta.render',
        name: 'render',
        kind: 'function',
        signature: 'function render(): void',
        signatures: ['function render(): void'],
        aliases: [],
        doc: { text: 'Beta render helper.', tags: [], blocks: [] },
        location: { line: 1, column: 1 },
        members: [],
      },
    ],
  };

  return {
    schemaVersion: 4,
    modules: [modA, modB],
    guides: [
      {
        id: 'guide:guides/intro',
        path: 'guides/intro.md',
        href: 'guides/intro.html',
        title: 'Intro',
        summary: 'Getting started guide.',
        text: '# Intro\n\nGetting started guide.',
        weight: 10,
      },
      {
        id: 'guide:guides/advanced',
        path: 'guides/advanced.md',
        href: 'guides/advanced.html',
        title: 'Advanced',
        summary: 'Deep dive.',
        text: '# Advanced\n\nDeep dive.',
        weight: 20,
      },
    ],
  };
}

describe('internal:docs/highlight', () => {
  it('classifies token kinds into CSS token classes', (t) => {
    t.equal(tokenClass('const', 'const'), 'tok-keyword');
    t.equal(tokenClass('"hello"', 'String'), 'tok-string');
    t.equal(tokenClass('`tpl`', 'Template'), 'tok-string');
    t.equal(tokenClass('42', 'decimal'), 'tok-number');
    t.equal(tokenClass('0xff', 'hex'), 'tok-number');
    t.equal(tokenClass('10n', 'bigint'), 'tok-number');
    t.equal(tokenClass('/abc/g', '/regexp/'), 'tok-regexp');
    t.equal(tokenClass('myVar', 'Identifier'), '');
    t.equal(shouldHighlightLanguage('ts'), true);
    t.equal(shouldHighlightLanguage('javascript'), true);
    t.equal(shouldHighlightLanguage('bash'), false);
  });

  it('extracts highlight spans for statements, open class headers, and bare members', (t) => {
    const stmtSpans = highlightSpans('const x: number = 42; // ok');
    t.ok(stmtSpans.some((span) => span.text === 'const'));
    t.ok(
      stmtSpans.some(
        (span) => span.text === '42' && tokenClass(span.text, span.kind) === 'tok-number',
      ),
    );
    t.ok(stmtSpans.some((span) => span.kind === 'comment' && span.text.includes('ok')));

    const headerSpans = highlightSpans('class Box<T> extends Base {');
    t.ok(headerSpans.some((span) => span.text === 'class'));
    t.ok(headerSpans.some((span) => span.text === 'Box'));

    const memberSpans = highlightSpans('readonly size: number');
    t.ok(memberSpans.some((span) => span.text === 'readonly'));
    t.ok(memberSpans.some((span) => span.text === 'size'));

    const emptyInvalid = parseHighlightSpans('const a = 1;', 'const a = 1;', 0, 12, 0);
    t.ok(emptyInvalid.length > 0);
  });

  it('renders highlighted HTML with escaping, UTF-8 offsets, and identifier links', (t) => {
    const code = '// café\nfunction make(): Widget<string>';
    const html = renderHighlightedTypeScript(code, {
      resolveIdentifier: (name) => (name === 'Widget' ? 'alpha.html#alpha.Widget' : undefined),
    });
    t.ok(html.includes('<span class="tok-comment">// café</span>'), 'preserves multi-byte comment');
    t.ok(html.includes('<span class="tok-keyword">function</span>'), 'highlights keyword');
    t.ok(
      html.includes('<a class="tok-type" href="alpha.html#alpha.Widget">Widget</a>'),
      'links resolved type identifier',
    );
    t.ok(html.includes('&lt;'), 'escapes angle brackets');
  });
});

describe('internal:docs/extract models', () => {
  it('parses comments, tags, references, summaries, and markdown via DocBlockModel', (t) => {
    const block = DocBlockModel.parseComment({
      text: [
        ' * First summary line.',
        ' *',
        ' * ```ts no_run',
        ' * # const hidden = 1;',
        ' * const visible = hidden + 1;',
        ' * ```',
        ' *',
        ' * [spec]: https://example.com/spec',
        ' * @internal',
      ].join('\n'),
      kind: 'block',
      start: 0,
      end: 10,
      leading: true,
      trailing: false,
      jsdoc: true,
      attachedTo: 11,
    });
    t.equal(block.hasTag('internal'), true);
    t.equal(block.hasTag('deprecated'), false);
    t.equal(block.firstSummary(), 'First summary line.');
    t.deepEqual(block.collectMarkdownReferences(), { spec: 'https://example.com/spec' });
    const codeItem = block.blocks.find((item) => item.kind === 'code');
    t.equal(codeItem?.code, 'const visible = hidden + 1;');
    t.equal(codeItem?.hiddenCode, 'const hidden = 1;\nconst visible = hidden + 1;');
    t.ok(block.toMarkdownLines().join('\n').includes('```ts'));
  });

  it('groups overloads, assigns IDs, and rewrites IDs via ModuleDocModel', (t) => {
    const mod: ModuleDoc = {
      id: 'module:util',
      path: 'src/util.ts',
      name: 'util',
      doc: DocBlockModel.empty().toJSON(),
      exports: [
        {
          id: '',
          name: 'parse',
          kind: 'function',
          signature: 'function parse(v: string): number',
          signatures: ['function parse(v: string): number'],
          aliases: [],
          doc: DocBlockModel.empty().toJSON(),
          members: [],
          location: { line: 1, column: 1 },
          overload: true,
        } as unknown as ModuleDoc['exports'][number],
        {
          id: '',
          name: 'parse',
          kind: 'function',
          signature: 'function parse(v: Uint8Array): number',
          signatures: ['function parse(v: Uint8Array): number'],
          aliases: [],
          doc: DocBlockModel.empty().toJSON(),
          members: [],
          location: { line: 2, column: 1 },
          overload: true,
        } as unknown as ModuleDoc['exports'][number],
      ],
    };
    const model = ModuleDocModel.from(mod);
    model.groupOverloads().assignDocIds();
    t.equal(mod.exports.length, 1);
    t.equal(mod.exports[0]?.id, 'util.parse');
    t.equal(mod.exports[0]?.signatures?.length, 2);

    model.rewriteSymbolIds('util', 'src/util');
    t.equal(mod.exports[0]?.id, 'src/util.parse');
  });
});

describe('internal:docs/render ApiDocModel & SidebarNode', () => {
  it('flattens, ranks, resolves, and formats symbols cleanly', (t) => {
    const model = ApiDocModel.from(sampleApi());
    const flat = model.flatten();
    t.equal(flat.length, 4, 'flattens top-level exports and class members');

    const exact = model.resolveSymbol('alpha.Widget');
    t.ok(!Array.isArray(exact) && exact !== null && exact.id === 'alpha.Widget');

    const ambiguous = model.resolveSymbol('render');
    t.ok(Array.isArray(ambiguous) && ambiguous.length === 2, 'returns multiple matches on tie');

    const ranked = model.findSymbols('createWidget');
    t.equal(ranked[0]?.id, 'alpha.createWidget');

    const shown = model.show('alpha.Widget.render');
    t.equal(shown.found, true);
    t.ok(shown.output.includes('### render'));
    t.ok(shown.output.includes('_Source: alpha.ts:10:3_'));

    const missed = model.show('doesNotExistAnywhere');
    t.equal(missed.found, false);
    t.ok(missed.output.includes('No documentation found for doesNotExistAnywhere'));
  });

  it('builds weighted, collapsed sidebar trees and detects output collisions', (t) => {
    const api = sampleApi();
    const model = ApiDocModel.from(api);
    const nav = model.navTree();
    t.equal(nav.length, 2, 'produces Docs and API Reference roots');
    t.equal(nav[0]?.label, 'Docs');
    t.deepEqual(
      nav[0]?.children.map((node) => node.label),
      ['Intro', 'Advanced'],
      'orders guides by weight',
    );
    t.equal(nav[1]?.label, 'API Reference');

    const tree = SidebarNode.buildTree([
      { label: 'Landing', href: 'a/b/index.html', kind: 'guide' },
      { label: 'Sub', href: 'a/b/sub.html', kind: 'guide' },
    ]);
    t.equal(tree.length, 1);
    t.equal(
      tree[0]?.entry?.href,
      'a/b/index.html',
      'promotes nested index guide to directory node',
    );

    const outputs = model.expectedOutputs('both');
    t.ok(outputs.has('alpha.md') && outputs.has('alpha.html') && outputs.has('index.html'));

    api.guides!.push({
      id: 'guide:dup',
      path: 'alpha.md',
      href: 'alpha.html',
      title: 'Alpha Guide',
      summary: '',
      text: '# Alpha',
    });
    model.disambiguateGuideOutputPaths();
    t.equal(api.guides!.at(-1)?.href, 'alpha/index.html', 'disambiguates colliding guide href');
    model.validateOutputPaths('both');

    api.guides!.push({
      id: 'guide:collision',
      path: 'beta.md',
      href: 'alpha/index.html',
      title: 'Collision',
      summary: '',
      text: '# Collision',
    });
    t.throws(() => model.validateOutputPaths('html'), /output path collision/);
  });
});

describe('internal:docs/index DocsIndexStore', () => {
  it('sanitizes FTS5 queries safely', (t) => {
    t.equal(toFtsQuery('  Widget.render() "test"  '), 'Widget.render test');
    t.equal(toFtsQuery('!!!'), '');
  });

  it('stores cache metadata, file parse cache, output manifest, and FTS5 index', async (t) => {
    if (!sqliteAvailable) {
      t.ok(true, 'sqlite unavailable on this host');
      return;
    }
    const dir = `/tmp/fino-docs-store-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const dbPath = `${dir}/docs.db`;
    try {
      const store = await DocsIndexStore.open(dbPath);
      try {
        await store.inCacheTransaction(async () => {
          await store.storeInputMetadata(['src'], ['types.d.ts']);
          await store.writeCachedFile(
            { path: 'src/alpha.ts', file: 'src/alpha.ts', kind: 'source', mtimeMs: 100, size: 50 },
            false,
            '{"cached":true}',
          );
          await store.writeCachedFile(
            { path: 'src/alpha.ts', file: 'src/alpha.ts', kind: 'source', mtimeMs: 100, size: 50 },
            true,
            '{"cachedPrivate":true}',
          );
        });

        const metadata = await store.readInputMetadata();
        t.deepEqual(metadata, { files: ['src'], types: ['types.d.ts'] });

        const publicCache = await store.readCachedFiles(false);
        t.equal(publicCache.get('src/alpha.ts')?.json, '{"cached":true}');
        const privateCache = await store.readCachedFiles(true);
        t.equal(privateCache.get('src/alpha.ts')?.json, '{"cachedPrivate":true}');

        await store.inCacheTransaction(async () => {
          await store.deleteCachedFile('src/alpha.ts', 'source', false);
        });
        t.equal((await store.readCachedFiles(false)).size, 0);
        t.equal((await store.readCachedFiles(true)).size, 1);

        const api = sampleApi();
        await store.rebuildIndex(api, async (s) => {
          await s.replaceOutputManifest(new Set(['alpha.md', 'beta.md']));
        });

        const hits = await store.searchHits('Widget');
        t.ok(
          hits.some((hit) => hit.id === 'alpha.Widget'),
          'indexes class export in FTS5',
        );

        const guideHits = await store.searchHits('Getting started');
        t.ok(
          guideHits.some((hit) => hit.id === 'guide:guides/intro'),
          'indexes guide in FTS5',
        );

        const formatted = await store.search('nonexistentxyzterm');
        t.equal(formatted, 'No results for nonexistentxyzterm\n');
      } finally {
        await store.close();
        // Idempotent second close must not throw.
        await store.close();
      }
    } finally {
      await fs.removeTree(dir);
    }
  });
});
