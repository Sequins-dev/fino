import { describe, it } from 'fino:test/test';
import { Fragment, defineRenderTarget, h, lowerTree } from 'fino:ui';
import { rawHtml, renderToHtml } from 'fino:ui/html';

describe('fino:ui/html', () => {
  it('serializes VNodes with escaped text, attributes, booleans, style objects, and fragments', (t) => {
    const html = renderToHtml(
      h(
        'section',
        {
          id: 'root',
          className: 'panel',
          hidden: false,
          disabled: true,
          style: { color: 'red', backgroundColor: 'white' },
          title: '"quoted" & <tag>',
        },
        h(
          Fragment,
          null,
          'Hello <Ada>',
          h('input', {
            name: 'q',
            value: 'a&b',
            checked: true,
          }),
        ),
      ),
    );

    t.equal(
      html,
      '<section id="root" class="panel" disabled style="color:red;background-color:white" title="&quot;quoted&quot; &amp; &lt;tag&gt;">Hello &lt;Ada&gt;<input name="q" value="a&amp;b" checked></section>',
    );
  });

  it('allows explicit raw HTML and rejects function props', (t) => {
    t.equal(renderToHtml(h('div', null, rawHtml('<span>ok</span>'))), '<div><span>ok</span></div>');
    t.throws(
      () => renderToHtml(h('button', { onclick: () => {} }, 'Run')),
      /function prop "onclick"/,
    );
  });

  it('fuses functional component lowering with HTML serialization and preserves lowered VNode references', (t) => {
    const Badge = (props: { label: string }) =>
      h('span', { style: { fontWeight: 'bold', backgroundColor: 'navy' } }, props.label);

    const html = renderToHtml(
      h(
        'div',
        { style: { backgroundColor: 'navy' } },
        h(Badge, { label: 'A' }),
        h(Badge, { label: '<B>' }),
      ),
    );
    t.equal(
      html,
      '<div style="background-color:navy"><span style="font-weight:bold;background-color:navy">A</span><span style="font-weight:bold;background-color:navy">&lt;B&gt;</span></div>',
    );

    defineRenderTarget('html-cow-test', {
      primitives: ['ul', 'li'],
    });
    const alreadyLowered = h('ul', { id: 'list' }, h('li', null, 'one'), h('li', null, 'two'));
    const lowered = lowerTree(alreadyLowered, 'html-cow-test');
    t.equal(lowered, alreadyLowered, 'already-lowered intrinsic VNode reference is preserved');
  });
});
