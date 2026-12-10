/**
 * internal:realm/import-map — ordered child-Realm import rule definitions and
 * `ImportMap` builder.
 *
 * Rules are evaluated with last-match-wins semantics after the parent Realm's
 * inherited rules. `ImportMap.deny()` starts from a wildcard deny-all baseline,
 * while `ImportMap.inherit()` explicitly starts from a wildcard inherit baseline.
 *
 * @internal
 */
import { ArrayIsArray, ObjectCreate, ObjectHasOwn, defineIndex } from 'internal:primordials';
import type { Facade } from './facade.ts';

/**
 * Wire-format representation of an import directive.
 *
 * Directives control how a child realm resolves an import that matches an
 * `ImportRule`. String forms are accepted for convenience and normalized to
 * the Rust serde layout before crossing the native bridge. `source` injects an
 * in-memory module, `remap` redirects to another specifier, and `facade`
 * exposes parent-side RPC handlers.
 *
 * ```ts no_run
 * import type { ImportDirectiveSer } from 'fino:realm';
 *
 * const directive: ImportDirectiveSer = {
 *   type: 'remap',
 *   target: './sandboxed-logger.ts',
 * };
 * ```
 */
export type ImportDirectiveSer =
  | 'inherit'
  | 'block'
  | { type: 'inherit' }
  | { type: 'block' }
  | { type: 'remap'; target: string }
  | { type: 'source'; code: string; source_map: string }
  | {
      type: 'facade';
      specifier: string;
      exports: string[];
      streams?: string[];
      sinks?: string[];
      source?: string;
      module?: string;
    };

/**
 * Import rule applied to module resolution inside a child realm.
 *
 * Rules are evaluated with last-match-wins semantics after the parent realm's
 * inherited rules. A matching rule may inherit, block, remap, inject source,
 * or expose a facade. Invalid patterns are rejected by the native loader when
 * the child realm is created.
 *
 * ```ts no_run
 * import type { ImportRule } from 'fino:realm';
 *
 * const rule: ImportRule = {
 *   pattern: 'fino:process',
 *   directive: 'block',
 * };
 * ```
 */
export interface ImportRule {
  /**
   * Optional pattern matching the importing module's specifier.
   *
   * When omitted, the rule can apply regardless of which module performs the
   * import. `from` rules are not an isolation boundary between modules of one
   * Realm; isolate untrusted code in its own Realm. Where the importer is
   * unknown, every `from`-scoped block applies.
   */
  from?: string;
  /**
   * Pattern matching the specifier being imported.
   *
   * `*` is commonly used as a baseline rule, with more specific patterns
   * appended later as overrides.
   */
  pattern: string;
  /**
   * Resolution action to apply when the rule matches.
   *
   * `inherit` falls back to the parent rule set, `block` rejects resolution,
   * and object forms remap, inject source, or expose a facade. `Facade`
   * instances are accepted and normalized during realm construction.
   */
  directive: ImportDirectiveSer | Facade;
}

/**
 * An ordered list of import rules to apply to a child Realm.
 *
 * Rules are last-match-wins. Use `ImportMap.deny([...overrides])` to start
 * with a block-all baseline and punch specific exceptions, or
 * `ImportMap.inherit([...overrides])` to inherit all and restrict specifics.
 *
 * The rules in this object are the *child-specific* overrides that are appended
 * after the parent's rules. The parent's rules always form the baseline.
 *
 * ```ts no_run
 * import { ImportMap, Realm } from 'fino:realm';
 *
 * const overrides = ImportMap.deny([
 *   { pattern: './worker-api.ts', directive: 'inherit' },
 * ]);
 * const realm = new Realm({ entry: './worker.ts', overrides });
 * ```
 */
export class ImportMap {
  readonly #rules: ImportRule[];

  /**
   * Create an ordered import map from explicit rules.
   *
   * The rules are stored as child-specific overrides and later appended after
   * parent rules without adding a wildcard baseline.
   */
  constructor(rules: ImportRule[]) {
    this.#rules = rules;
  }

  /**
   * Deny everything by default; allow, remap, or facade specific specifiers.
   *
   * Prepends `{ pattern: '*', directive: 'block' }` followed by `overrides`.
   */
  static deny(overrides: ImportRule[]): ImportMap {
    const rules: ImportRule[] = [];
    defineIndex(rules, 0, { pattern: '*', directive: 'block' });
    if (ArrayIsArray(overrides)) {
      for (let i = 0; i < overrides.length; i++) defineIndex(rules, i + 1, overrides[i]!);
    } else {
      for (const rule of overrides as Iterable<ImportRule>) defineIndex(rules, rules.length, rule);
    }
    return new ImportMap(rules);
  }

  /**
   * Inherit everything from the parent by default; restrict specific specifiers.
   *
   * Prepends `{ pattern: '*', directive: 'inherit' }` followed by `overrides`.
   */
  static inherit(overrides: ImportRule[]): ImportMap {
    const rules: ImportRule[] = [];
    defineIndex(rules, 0, { pattern: '*', directive: 'inherit' });
    if (ArrayIsArray(overrides)) {
      for (let i = 0; i < overrides.length; i++) defineIndex(rules, i + 1, overrides[i]!);
    } else {
      for (const rule of overrides as Iterable<ImportRule>) defineIndex(rules, rules.length, rule);
    }
    return new ImportMap(rules);
  }

  /**
   * Return the ordered rules stored in this map.
   *
   * @internal
   */
  toRules(): ImportRule[] {
    return this.#rules;
  }
}

/**
 * Snapshot caller-supplied `overrides` into null-prototype `ImportRule` copies
 * so prototype pollution cannot supply `from`, `pattern`, or `directive`.
 *
 * @internal
 */
export function snapshotImportRules(
  overrides: ImportMap | ImportRule[] | undefined,
  includeReplRule: boolean,
): ImportRule[] {
  const rawRules: ImportRule[] =
    overrides instanceof ImportMap
      ? overrides.toRules()
      : overrides === undefined
        ? []
        : ArrayIsArray(overrides)
          ? overrides
          : [...overrides];
  const rules: ImportRule[] = [];
  for (let i = 0; i < rawRules.length; i++) {
    const rule = rawRules[i]!;
    const copy = ObjectCreate(null) as ImportRule;
    if (ObjectHasOwn(rule, 'from') && rule.from !== undefined) copy.from = rule.from;
    copy.pattern = ObjectHasOwn(rule, 'pattern') ? rule.pattern : (undefined as unknown as string);
    copy.directive = ObjectHasOwn(rule, 'directive')
      ? rule.directive
      : (undefined as unknown as ImportRule['directive']);
    defineIndex(rules, i, copy);
  }
  if (includeReplRule) {
    const replRule = ObjectCreate(null) as ImportRule;
    replRule.pattern = 'internal:repl-handler';
    replRule.directive = 'inherit';
    defineIndex(rules, rules.length, replRule);
  }
  return rules;
}
