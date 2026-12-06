/**
 * internal:commands/code/picker — a keyboard list shown in the `fino code`
 * footer.
 *
 * The model chooser and the session manager are both "pick one row from a
 * list, maybe act on it": this is that list, as an application component over
 * the catalog's `MenuList` and `ListSelection`. It adds grouping, a typed
 * filter, a status line and per-key actions; selection movement, header and
 * disabled-row skipping and the scroll window are `ListSelection`'s.
 *
 * Up/Down, PageUp/PageDown and Home/End move the selection. Enter picks and
 * Esc cancels. A filterable picker narrows its rows as the user types;
 * otherwise the caller's `actions` claim single keys such as `r` or `a` for
 * the selected row.
 *
 * It renders into the footer the caller repaints, so it sits above the
 * composer without taking over the screen, and the terminal keeps its
 * scrollback, selection and find.
 *
 * ```ts no_run
 * import { Picker } from 'internal:commands/code/picker';
 *
 * const picker = new Picker({
 *   title: 'Model',
 *   filterable: true,
 *   onPick: (item) => console.log('picked', item.key),
 *   onCancel: () => console.log('closed'),
 * });
 * picker.setItems([{ key: 'gpt-4o', label: 'gpt-4o', group: 'openai' }]);
 * ```
 *
 * @internal
 */
import { createSignal, h, type VNode } from 'fino:ui';
import {
  HStack,
  ListSelection,
  MenuList,
  Text,
  VStack,
  type MenuItem,
  type UiKeyEvent,
} from 'fino:ui/components';
import { styles } from 'fino:ui/components/theme';

/** One row of a {@link Picker}. */
export interface PickerItem {
  /** Stable identity, passed back to `onPick` and actions. */
  key: string;
  /** Text shown for the row and matched by the filter. */
  label: string;
  /** Dimmed text after the label, also matched by the filter. */
  detail?: string;
  /** Rows with the same group are listed together under a header. */
  group?: string;
  /** Marks the row in use; it is selected when the picker opens. */
  current?: boolean;
  /** Shown but never selected. */
  disabled?: boolean;
}

/** Options for {@link Picker}. */
export interface PickerOptions {
  /** Heading above the rows. */
  title: string;
  /** Typed text filters the rows; otherwise keys go to `actions`. */
  filterable?: boolean;
  /** Maximum rows visible at once; defaults to 10. */
  maxRows?: number;
  /** Key hints shown under the rows, such as `r rename`. */
  hints?: readonly string[];
  /** Enter on a row. */
  onPick: (item: PickerItem) => void;
  /** Esc. */
  onCancel: () => void;
  /** Single printable keys acting on the selected row (unfiltered pickers). */
  actions?: Readonly<Record<string, (item: PickerItem | null) => void>>;
  /** Sees every key first; returning true consumes it, such as Ctrl+R to reload. */
  intercept?: (event: UiKeyEvent) => boolean;
}

const DEFAULT_ROWS = 10;

/** Keyboard list for the `fino code` footer. */
export class Picker {
  readonly #opts: PickerOptions;
  readonly #selection: ListSelection;
  #items: readonly PickerItem[] = [];
  #filter = '';
  #status = '';
  /** Bumped on every change so a footer reading it repaints. */
  readonly #version = createSignal(0);

  constructor(opts: PickerOptions) {
    this.#opts = opts;
    this.#selection = new ListSelection({ maxRows: opts.maxRows ?? DEFAULT_ROWS });
  }

  /** Replace the rows, keeping the selection when its row survives. */
  setItems(items: readonly PickerItem[]): void {
    const opening = this.#items.length === 0;
    this.#items = items;
    this.#refresh();
    const current = items.find((item) => item.current && !item.disabled);
    if (opening && current !== undefined) this.#selection.selectKey(current.key);
    this.#changed();
  }

  /** A line under the rows, such as `Loading…` or an error; empty clears it. */
  setStatus(text: string): void {
    this.#status = text;
    this.#changed();
  }

  /** Text typed into a filterable picker. */
  get filter(): string {
    return this.#filter;
  }

  /** The selected row, if any. */
  selected(): PickerItem | null {
    const key = this.#selection.selectedKey;
    return this.#items.find((item) => item.key === key) ?? null;
  }

  /** Rows matching the filter, grouped in first-appearance order. */
  visible(): PickerItem[] {
    const needle = this.#filter.toLowerCase();
    const groups = new Map<string | undefined, PickerItem[]>();
    for (const item of this.#items) {
      const text = `${item.label}\n${item.detail ?? ''}`.toLowerCase();
      if (needle !== '' && !text.includes(needle)) continue;
      const list = groups.get(item.group) ?? [];
      list.push(item);
      groups.set(item.group, list);
    }
    return [...groups.values()].flat();
  }

  /** Handle a key; returns whether the picker used it. */
  onKey(event: UiKeyEvent): boolean {
    if (this.#opts.intercept?.(event)) return true;
    if (event.key === 'escape') {
      this.#opts.onCancel();
      return true;
    }
    if (event.key === 'enter') {
      const item = this.selected();
      if (item !== null) this.#opts.onPick(item);
      return true;
    }
    if (this.#selection.handleKey(event)) {
      this.#changed();
      return true;
    }
    if (event.ctrl || event.alt) return false;
    if (this.#opts.filterable) {
      if (event.key === 'backspace') {
        this.#setFilter(this.#filter.slice(0, -1));
        return true;
      }
      const text = event.text ?? (event.key.length === 1 ? event.key : '');
      if (text === '' || text < ' ') return false;
      this.#setFilter(this.#filter + text);
      return true;
    }
    const action = this.#opts.actions?.[event.key];
    if (action === undefined) return false;
    action(this.selected());
    return true;
  }

  /** The picker's footer rows. */
  render(): VNode {
    this.#version.get();
    const rows: VNode[] = [
      h(HStack, {
        gap: 1,
        children: [
          h(Text, { children: [this.#opts.title], style: [styles.accent, styles.bold] }),
          this.#opts.filterable
            ? h(Text, {
                children: [this.#filter === '' ? 'type to filter' : `filter: ${this.#filter}`],
                style: styles.muted,
              })
            : null,
        ],
      }),
    ];
    if (this.#selection.items.length > 0) {
      rows.push(
        h(MenuList, {
          items: this.#selection.items,
          selectedKey: this.#selection.selectedKey,
          top: this.#selection.top,
          maxRows: this.#selection.maxRows,
        }),
      );
    } else if (this.#status === '') {
      rows.push(h(Text, { children: ['No matches.'], style: styles.muted }));
    }
    if (this.#status !== '') {
      rows.push(h(Text, { children: [this.#status], style: styles.muted, wrap: true }));
    }
    const hints = ['↑↓ move', 'enter select', 'esc close', ...(this.#opts.hints ?? [])];
    rows.push(h(Text, { children: [hints.join(' · ')], style: styles.muted }));
    return h(VStack, { children: rows });
  }

  #setFilter(filter: string): void {
    this.#filter = filter;
    this.#refresh();
    this.#changed();
  }

  #refresh(): void {
    this.#selection.setItems(menuItems(this.visible()));
  }

  #changed(): void {
    this.#version.set(this.#version.get() + 1);
  }
}

/** Catalog menu rows: a header before each named group. */
function menuItems(items: readonly PickerItem[]): MenuItem[] {
  const out: MenuItem[] = [];
  let group: string | undefined;
  for (const item of items) {
    if (item.group !== undefined && item.group !== group) {
      out.push({ kind: 'header', label: item.group });
    }
    group = item.group;
    out.push({
      key: item.key,
      label: item.current ? `${item.label} (current)` : item.label,
      ...(item.detail !== undefined ? { detail: item.detail } : {}),
      ...(item.disabled ? { disabled: true } : {}),
    });
  }
  return out;
}
