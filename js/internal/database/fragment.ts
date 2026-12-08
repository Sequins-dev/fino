/**
 * internal:database/fragment — branded, structured SQL fragments.
 *
 * The one implementation behind the `sql` tag in `fino:database` and the
 * functions generated from `.sql` modules by `fino:database/sql`. A fragment
 * keeps its SQL as an ordered list of text pieces and value slots, so
 * composing fragments concatenates structure and renumbers slots without ever
 * re-parsing rendered SQL (a `$1` inside a literal or a `$$` body is just
 * text).
 *
 * Fragments are branded by a private class field: `Fragment.is()` accepts
 * only instances constructed here. A plain object shaped like a fragment —
 * for example one built from untrusted data — is therefore bound as an
 * ordinary value or rejected, never spliced into SQL text.
 */
import type { DbValue, SqlFragment } from 'fino:database';

/** A text piece of SQL or the index of a bound value slot. */
type Part = string | number;

/** SQL dialect that decides how value slots render. */
export type FragmentDialect = 'sqlite' | 'postgres';

/** Immutable, branded SQL fragment. */
export class Fragment implements SqlFragment {
  readonly kind = 'sql';
  readonly values: DbValue[];
  readonly #parts: readonly Part[];
  /** Use `FragmentBuilder`; parts and values must already agree. */
  constructor(parts: Part[], values: DbValue[]) {
    this.#parts = Object.freeze(parts);
    this.values = Object.freeze(values) as DbValue[];
  }
  /** Render with `$n` slots for Postgres and `?` slots for SQLite. */
  text(dialect: FragmentDialect): string {
    let out = '';
    for (const part of this.#parts) {
      if (typeof part === 'string') out += part;
      else out += dialect === 'postgres' ? `$${part + 1}` : '?';
    }
    return out;
  }
  /** True only for fragments constructed by this module. */
  static is(value: unknown): value is Fragment {
    return typeof value === 'object' && value !== null && #parts in value;
  }
  /** Structured parts of a branded fragment, for composition. */
  static parts(fragment: Fragment): readonly Part[] {
    return fragment.#parts;
  }
}

/** Accumulates text, bound values, and nested fragments into a `Fragment`. */
export class FragmentBuilder {
  readonly #parts: Part[] = [];
  readonly #values: DbValue[] = [];
  /** Append trusted SQL text verbatim. */
  text(text: string): this {
    if (text) this.#parts.push(text);
    return this;
  }
  /** Append a bound value slot. */
  value(value: DbValue): this {
    this.#parts.push(this.#values.length);
    this.#values.push(value);
    return this;
  }
  /** Splice a branded fragment, renumbering its value slots. */
  fragment(fragment: Fragment): this {
    const offset = this.#values.length;
    for (const part of Fragment.parts(fragment))
      this.#parts.push(typeof part === 'string' ? part : part + offset);
    this.#values.push(...fragment.values);
    return this;
  }
  /** Append a branded fragment by splicing, anything else as a bound value. */
  item(value: unknown): this {
    return Fragment.is(value) ? this.fragment(value) : this.value(value as DbValue);
  }
  /** Freeze the accumulated parts into a fragment. */
  build(): Fragment {
    return new Fragment(this.#parts.slice(), this.#values.slice());
  }
}
