/** The footer list behind `fino code`'s `/model` chooser and session manager. */
import { describe, it } from 'fino:test/test';
import { renderFrame } from 'fino:tty/tui';
import type { UiKeyEvent } from 'fino:ui/components';
import { Picker, type PickerItem, type PickerOptions } from 'internal:commands/code/picker';

const key = (name: string, extra: Partial<UiKeyEvent> = {}): UiKeyEvent => ({
  type: 'key',
  key: name,
  ...extra,
});
const typed = (text: string): UiKeyEvent => key(text, { text });

/** Plain text of the picker's rows. */
function screen(picker: Picker, height = 16): string {
  // eslint-disable-next-line no-control-regex
  return renderFrame(picker.render(), { width: 60, height }).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
}

function open(
  items: PickerItem[],
  opts: Partial<PickerOptions> = {},
): { picker: Picker; picked: string[]; cancelled: () => number } {
  const picked: string[] = [];
  let cancelled = 0;
  const picker = new Picker({
    title: 'Pick',
    onPick: (item) => picked.push(item.key),
    onCancel: () => cancelled++,
    ...opts,
  });
  picker.setItems(items);
  return { picker, picked, cancelled: () => cancelled };
}

const MODELS: PickerItem[] = [
  { key: 'o:b', label: 'gpt-b', group: 'openai' },
  { key: 'a:x', label: 'claude-x', group: 'anthropic' },
  { key: 'o:a', label: 'gpt-a', group: 'openai', current: true },
  { key: 'a:y', label: 'claude-y', group: 'anthropic', disabled: true },
];

describe('Picker', () => {
  it('groups rows under headers and starts on the current row', (t) => {
    const { picker } = open(MODELS);
    t.deepEqual(
      picker.visible().map((item) => item.key),
      ['o:b', 'o:a', 'a:x', 'a:y'],
      'groups keep first-appearance order',
    );
    t.equal(picker.selected()?.key, 'o:a');
    const text = screen(picker);
    t.ok(text.indexOf('openai') < text.indexOf('gpt-b'), text);
    t.ok(text.indexOf('gpt-a (current)') < text.indexOf('anthropic'), text);
  });

  it('moves past headers and disabled rows without wrapping', (t) => {
    const { picker } = open(MODELS);
    t.ok(picker.onKey(key('down')));
    t.equal(picker.selected()?.key, 'a:x', 'the anthropic header is skipped');
    picker.onKey(key('down'));
    t.equal(picker.selected()?.key, 'a:x', 'the disabled row is never selected');
    picker.onKey(key('home'));
    t.equal(picker.selected()?.key, 'o:b');
    picker.onKey(key('up'));
    t.equal(picker.selected()?.key, 'o:b', 'no wrap at the top');
  });

  it('filters as the user types and picks with Enter', (t) => {
    const { picker, picked } = open(MODELS, { filterable: true });
    for (const ch of 'claude') picker.onKey(typed(ch));
    t.equal(picker.filter, 'claude');
    t.deepEqual(
      picker.visible().map((item) => item.key),
      ['a:x', 'a:y'],
    );
    t.equal(picker.selected()?.key, 'a:x', 'the selection moves into the matches');
    t.match(screen(picker), /filter: claude/);
    picker.onKey(key('backspace'));
    t.equal(picker.filter, 'claud');
    picker.onKey(key('enter'));
    t.deepEqual(picked, ['a:x']);
  });

  it('matches the detail text and says when nothing matches', (t) => {
    const { picker } = open(
      [
        { key: '1', label: 'Fix loader', detail: 'code-abc' },
        { key: '2', label: 'Docs', detail: 'code-def' },
      ],
      { filterable: true },
    );
    for (const ch of 'def') picker.onKey(typed(ch));
    t.deepEqual(
      picker.visible().map((item) => item.key),
      ['2'],
    );
    for (const ch of 'zzz') picker.onKey(typed(ch));
    t.equal(picker.selected(), null);
    t.match(screen(picker), /No matches\./);
    picker.onKey(key('enter'));
  });

  it('closes on Esc and leaves control keys to the caller', (t) => {
    const { picker, cancelled } = open(MODELS, { filterable: true });
    t.ok(picker.onKey(key('escape')));
    t.equal(cancelled(), 1);
    t.notOk(picker.onKey(key('c', { ctrl: true })), 'ctrl keys are not filter text');
    t.equal(picker.filter, '');
  });

  it('routes single keys to actions when not filterable', (t) => {
    const acted: Array<string | null> = [];
    const { picker } = open(MODELS, {
      actions: { r: (item) => acted.push(item?.key ?? null) },
    });
    t.ok(picker.onKey(typed('r')));
    t.notOk(picker.onKey(typed('q')), 'an unbound key is not consumed');
    t.deepEqual(acted, ['o:a']);
  });

  it('lets intercept claim keys first', (t) => {
    let reloads = 0;
    const { picker, cancelled } = open(MODELS, {
      intercept: (event) => {
        if (event.key !== 'escape' || !event.ctrl) return false;
        reloads++;
        return true;
      },
    });
    picker.onKey(key('escape', { ctrl: true }));
    t.equal(reloads, 1);
    t.equal(cancelled(), 0);
  });

  it('keeps the selection across a reload and windows long lists', (t) => {
    const many = Array.from({ length: 30 }, (_, i) => ({ key: `m${i}`, label: `model-${i}` }));
    const { picker } = open(many, { maxRows: 5 });
    for (let i = 0; i < 12; i++) picker.onKey(key('down'));
    t.equal(picker.selected()?.key, 'm12');
    const text = screen(picker);
    t.ok(text.includes('model-12') && !text.includes('model-0 '), text);
    t.match(text, /… \d+ more/);
    picker.setItems([...many].reverse());
    t.equal(picker.selected()?.key, 'm12', 'the same row stays selected');
  });

  it('shows a status line in place of rows while loading', (t) => {
    const { picker } = open([]);
    picker.setStatus('Loading models…');
    const text = screen(picker);
    t.match(text, /Loading models…/);
    t.notOk(text.includes('No matches.'), 'loading is not an empty result');
  });
});
