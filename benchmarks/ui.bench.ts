/**
 * Benchmarks for fino:ui, fino:ui/html, fino:ui/jsx-runtime, and fino:ui/portable.
 *
 * Covers `h()` and `jsx`/`jsxs` VNode construction, `lowerTree()`,
 * `renderToHtml()` / `htmlSink()` (including style objects and HTML escaping),
 * signal updates, keyed reconciliation, and `toPortable()`.
 *
 * Run with: ./target/release/fino bench benchmarks/ui.bench.ts
 */
import { bench } from 'fino:bench';
import { createRenderer, createSignal, h, lowerTree, renderStatic } from 'fino:ui';
import { htmlSink, renderToHtml } from 'fino:ui/html';
import { Fragment, jsx, jsxs } from 'fino:ui/jsx-runtime';
import { portableSink, toPortable } from 'fino:ui/portable';

const tree = h(
  'row',
  null,
  h('cell', { key: 'a', value: 1 }, 'a'),
  h('cell', { key: 'b', value: 2 }, 'b'),
  h('cell', { key: 'c', value: 3 }, 'c'),
);

const reordered = h(
  'row',
  null,
  h('cell', { key: 'c', value: 4 }, 'c'),
  h('cell', { key: 'a', value: 1 }, 'a'),
  h('cell', { key: 'b', value: 2 }, 'b'),
);

function Badge(props: { label: string; tone?: string }) {
  return h(
    'span',
    {
      class: `badge badge-${props.tone ?? 'neutral'}`,
      style: { fontWeight: '600', paddingInline: '6px' },
    },
    props.label,
  );
}

function buildHtmlPageVNode(rowCount: number) {
  return jsxs('main', {
    id: 'dashboard',
    class: 'layout-main',
    style: { display: 'flex', flexDirection: 'column', gap: '12px' },
    children: [
      jsx('h1', { children: 'Runtime Telemetry & Benchmarks <v1>' }),
      jsxs('table', {
        class: 'metrics-table',
        children: [
          jsx('tbody', {
            children: Array.from({ length: rowCount }, (_, i) =>
              jsxs(
                'tr',
                {
                  class: i % 2 === 0 ? 'even' : 'odd',
                  'data-row': String(i),
                  children: [
                    jsx('td', { children: `service-${i}` }),
                    jsx('td', {
                      children: h(Badge, {
                        label: i % 5 === 0 ? 'warn & retry' : 'healthy',
                        tone: i % 5 === 0 ? 'warn' : 'ok',
                      }),
                    }),
                    jsx('td', {
                      style: { textAlign: 'right', fontVariantNumeric: 'tabular-nums' },
                      children: `${(i * 1.37).toFixed(2)} ms`,
                    }),
                    jsx('td', {
                      children: `GET /api/v1/items?id=${i}&sort="desc"`,
                    }),
                  ],
                },
                `row-${i}`,
              ),
            ),
          }),
        ],
      }),
    ],
  });
}

const HTML_PAGE_64 = buildHtmlPageVNode(64);
const LOWERED_HTML_64 = lowerTree(HTML_PAGE_64, 'html');

bench('ui core & reconciliation', (b) => {
  b.measure('h tree', () =>
    h('row', null, h('cell', { key: 'a' }, 'a'), h('cell', { key: 'b' }, 'b')),
  );
  b.measure('signal batched writes', () => {
    const signal = createSignal(0);
    signal.subscribe(() => {});
    signal.set(1);
    signal.set(2);
  });
  b.measure('keyed reconcile', {
    setup() {
      const root = { children: [] as any[] };
      const renderer = createRenderer({
        createNode(type, props) {
          return { type, props, children: [] as any[] };
        },
        createText(text) {
          return { type: '#text', text, children: [] as any[] };
        },
        updateNode(node, props) {
          node.props = props;
        },
        setText(node, text) {
          node.text = text;
        },
        insertChild(parent, child, index) {
          parent.children.splice(index, 0, child);
        },
        moveChild(parent, child, index) {
          const from = parent.children.indexOf(child);
          if (from >= 0) parent.children.splice(from, 1);
          parent.children.splice(index, 0, child);
        },
        removeChild(parent, child) {
          const from = parent.children.indexOf(child);
          if (from >= 0) parent.children.splice(from, 1);
        },
      });
      renderer.render(tree, root);
      return { renderer, root, flip: false };
    },
    fn(ctx) {
      ctx.flip = !ctx.flip;
      ctx.renderer.render(ctx.flip ? reordered : tree, ctx.root);
    },
  });
});

bench('ui/jsx-runtime & lowerTree', (b) => {
  b.measure('jsx/jsxs build 64-row page tree', () => buildHtmlPageVNode(64));
  b.measure('Fragment with 16 jsx children', () =>
    jsxs(Fragment, {
      children: Array.from({ length: 16 }, (_, i) =>
        jsx('span', { children: `item-${i}` }, String(i)),
      ),
    }),
  );
  b.measure('lowerTree (64-row component tree -> html)', () => lowerTree(HTML_PAGE_64, 'html'));
  b.measure('lowerTree (already lowered tree, no-op)', () => lowerTree(LOWERED_HTML_64, 'html'));
});

bench('ui/html SSR rendering', (b) => {
  b.measure('renderToHtml (64-row component table + escaping)', () => renderToHtml(HTML_PAGE_64));
  b.measure('renderToHtml (64-row already-lowered table)', () => renderToHtml(LOWERED_HTML_64));
  b.measure('renderStatic through htmlSink (64-row table)', () =>
    renderStatic(() => HTML_PAGE_64, htmlSink()),
  );
});

bench('ui/portable', (b) => {
  const page = h(
    'main',
    { id: 'root', 'data-page': 'report' },
    ...Array.from({ length: 64 }, (_, index) =>
      h(
        'row',
        { key: index, index, selected: index % 3 === 0 },
        h('cell', { span: 2 }, `label ${index}`),
        h('cell', {
          action: { action: 'open', url: '/x', view: 'v', revision: 0, request: 'r' },
        }),
      ),
    ),
  );
  b.measure('toPortable page tree', () => toPortable(page));
  b.measure('renderStatic through portableSink', () => renderStatic(() => page, portableSink()));
});
