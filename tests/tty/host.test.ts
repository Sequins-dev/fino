import { describe, it } from 'fino:test/test';
import { createRenderer, h } from 'fino:ui';
import { TerminalNode, createTerminalRoot, terminalHost } from 'internal:tty/host';
import { layout, measure } from 'internal:tty/layout';

describe('internal:tty/host retained reconciliation', () => {
  it('preserves node identity and avoids dirtying unchanged props', (t) => {
    const root = createTerminalRoot();
    const renderer = createRenderer(terminalHost());
    renderer.render(h('box', { direction: 'column' }, h('text', { bold: true }, 'one')), root);
    const box = root.children[0]!;
    const text = box.children[0]!;
    const revision = root.revision;

    renderer.render(h('box', { direction: 'column' }, h('text', { bold: true }, 'one')), root);
    t.equal(root.children[0], box, 'the root host node is retained');
    t.equal(root.children[0]!.children[0], text, 'the child host node is retained');
    t.equal(root.revision, revision, 'equal props and text do not dirty the tree');

    renderer.render(h('box', { direction: 'column' }, h('text', { bold: true }, 'two')), root);
    t.equal(root.children[0]!.children[0], text, 'a text update preserves host identity');
    t.ok(root.revision > revision, 'a visible text update dirties the retained root');
  });

  it('retains keyed children across reordering and releases removed subtrees', (t) => {
    const root = createTerminalRoot();
    const released: string[] = [];
    root.onRelease = (node) => released.push(String(node.props.id ?? node.type));
    const renderer = createRenderer(terminalHost());
    renderer.render(
      h(
        'box',
        null,
        h('text', { key: 'a', id: 'a' }, 'A'),
        h('box', { key: 'b', id: 'b' }, h('text', { id: 'nested' }, 'B')),
      ),
      root,
    );
    const box = root.children[0]!;
    const a = box.children[0]!;
    const b = box.children[1]!;

    renderer.render(
      h(
        'box',
        null,
        h('box', { key: 'b', id: 'b' }, h('text', { id: 'nested' }, 'B')),
        h('text', { key: 'a', id: 'a' }, 'A'),
      ),
      root,
    );
    t.deepEqual(box.children, [b, a], 'keyed children move without replacement');

    renderer.render(h('box', null, h('text', { key: 'a', id: 'a' }, 'A')), root);
    t.deepEqual(released, ['b', 'nested', '#text'], 'removal releases the complete subtree');
  });

  it('updates handler closures without invalidating visual layout', (t) => {
    const root = createTerminalRoot();
    const renderer = createRenderer(terminalHost());
    const first = (): string => 'first';
    const second = (): string => 'second';
    renderer.render(h('clickable', { onClick: first }, h('text', null, 'same')), root);
    const revision = root.revision;

    renderer.render(h('clickable', { onClick: second }, h('text', null, 'same')), root);

    t.equal(root.revision, revision, 'a new handler closure does not dirty layout');
    t.equal(root.children[0]!.props.onClick, second, 'dispatch still sees the current handler');
  });

  it('collocates tree traversal, focusability, paint bounds, and measure cache invalidation on TerminalNode', (t) => {
    const root = createTerminalRoot();
    const box = new TerminalNode('box', { id: 'outer' });
    const clickable = new TerminalNode('clickable', { id: 'btn', onClick: () => {} });
    const disabled = new TerminalNode('clickable', {
      id: 'off',
      disabled: true,
      onClick: () => {},
    });
    const focusableBox = new TerminalNode('box', { id: 'fbox', focusable: true });
    const text = new TerminalNode('text', { id: 'label' });
    const leaf = new TerminalNode('#text', {}, 'hi');

    box.parent = root;
    root.children.push(box);
    box.insertChild(clickable, 0);
    box.insertChild(disabled, 1);
    box.insertChild(focusableBox, 2);
    clickable.insertChild(text, 0);
    text.insertChild(leaf, 0);

    t.equal(box.parentNode, null, 'top-level node has null parentNode');
    t.equal(leaf.parentNode, text, 'nested node exposes parentNode');
    t.equal(leaf.root(), root, 'root() walks to TerminalRoot');
    t.equal(
      leaf.closest((n) => n.isFocusable),
      clickable,
      'closest() finds nearest focusable ancestor',
    );
    t.equal(clickable.isFocusable, true);
    t.equal(clickable.isActivatable, true);
    t.equal(disabled.isFocusable, false);
    t.equal(disabled.isActivatable, false);
    t.equal(focusableBox.isFocusable, true);
    t.equal(text.isFocusable, false);

    const visited: string[] = [];
    box.walk((n) => visited.push(String(n.props.id ?? n.type)));
    t.deepEqual(visited, ['outer', 'btn', 'label', '#text', 'off', 'fbox']);

    // Layout caches measurements on TerminalNode and records paint bounds/order.
    const measured = measure(box, { width: 20 });
    t.deepEqual(box.getCachedMeasure('20x'), measured, 'measure populates per-node cache');
    layout(box, { width: 20, height: 5 });
    t.ok(clickable.rect !== undefined, 'paint records rect on TerminalNode');
    t.ok(typeof clickable.paintOrder === 'number', 'paint records order on TerminalNode');
    t.equal(clickable.contains(clickable.rect!.x, clickable.rect!.y), true);
    t.equal(clickable.contains(99, 99), false);

    // Leaf text mutation invalidates cache all the way up to root.
    const revBefore = root.revision;
    leaf.setText('longer text');
    t.equal(leaf.getCachedMeasure('20x'), undefined);
    t.equal(text.getCachedMeasure('20x'), undefined);
    t.equal(box.getCachedMeasure('20x'), undefined, 'ancestor measure cache invalidated');
    t.equal(root.revision, revBefore + 1, 'root revision bumped');

    // Removing a child releases its paint bounds and subtree links.
    const released: TerminalNode[] = [];
    root.onRelease = (n) => released.push(n);
    box.removeChild(clickable);
    t.equal(clickable.parent, null);
    t.equal(clickable.rect, undefined, 'release clears paint rect');
    t.equal(clickable.paintOrder, undefined, 'release clears paint order');
    t.deepEqual(released, [clickable, text, leaf]);
  });
});
