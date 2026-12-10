/**
 * internal:realm/entry-authority — import-rule snapshots for Realm creation.
 *
 * The loader authorizes each child Realm's entry and rules in Rust, against
 * the creating module's authority. This module only turns caller-supplied
 * rules into plain data, read exactly once, so what Rust authorizes is what
 * every later step (watch reloads, remote spawns) uses.
 *
 * Normalisation is a convenience, not a boundary: Rust re-reads the result by
 * own data properties and validates every rule against the creator's
 * authority. Builtins that start a Realm from a private module select a
 * Rust-built recipe with `mintEntryToken(kind)` from `internal:realm-native`
 * and pass the single-use token as `entryToken`; no rule a builtin passes
 * from JavaScript carries more authority than its caller's.
 *
 * @internal
 */

import {
  ArrayPrototypeMap,
  ObjectCreate,
  ObjectHasOwn,
  StringCtor,
  structuredClone,
} from 'internal:primordials';

/** An import rule as accepted by `fino:realm`, before wire normalisation. @internal */
export interface EntryRule {
  from?: string;
  pattern: string;
  directive: unknown;
}

/** A rule in the plain form the native rule parser accepts. @internal */
export interface WireRule {
  from?: string;
  pattern: string;
  directive: { type: string; [key: string]: unknown };
}

/**
 * Normalise a user-facing directive (`'inherit'`, `'block'`, a Facade, or a
 * wire object) to the plain value the native rule parser accepts.
 *
 * @internal
 */
export function normaliseDirective(d: unknown): { type: string; [k: string]: unknown } {
  if (d === 'inherit' || d === 'block') return { type: d };
  if (typeof d === 'object' && d !== null) {
    const facade = d as { toDirective?: () => unknown };
    if (typeof facade.toDirective === 'function')
      return facade.toDirective() as { type: string; [k: string]: unknown };
    if (ObjectHasOwn(d, 'type')) return d as { type: string; [k: string]: unknown };
  }
  return { type: 'inherit' };
}

/**
 * Normalise a rule array to plain, independent data. Each rule property is
 * read once and the result is structured-cloned, so later mutation of the
 * caller's objects (or getters on them) cannot change it.
 *
 * @internal
 */
export function normaliseRules(rules: readonly EntryRule[]): WireRule[] {
  return structuredClone(
    ArrayPrototypeMap(rules, (rule) => {
      const out = ObjectCreate(null) as WireRule;
      if (ObjectHasOwn(rule, 'from') && rule.from !== undefined) {
        out.from = StringCtor(rule.from);
      }
      out.pattern = StringCtor(ObjectHasOwn(rule, 'pattern') ? rule.pattern : undefined);
      out.directive = normaliseDirective(
        ObjectHasOwn(rule, 'directive') ? rule.directive : undefined,
      );
      return out;
    }),
  );
}
