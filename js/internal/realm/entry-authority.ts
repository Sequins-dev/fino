/**
 * internal:realm/entry-authority — caller authority for module entrypoints.
 *
 * A Realm's bootstrap imports its entry with builtin authority, and builtins
 * such as `simulate()` import an entry a caller names. Either would let a
 * caller load a module its own import rules deny, so every public API that
 * accepts an entry checks it here with the caller's authority first:
 *
 * - `internal:*` entries (including `internal:guest/*`) are refused;
 * - an entry, or any remap target it leads to, that the caller's own Realm
 *   blocks is refused (the new Realm's rules may deny everything, including
 *   its entry, so they never decide this);
 * - an entry defined by a `source`, Facade, or installed-module rule is
 *   accepted, because that module runs with its author's authority.
 *
 * Builtins that legitimately start from a private module mark their options
 * with `builtinEntry()`. Only builtins can import this module, so holding that
 * function is the proof of builtin authority; user code cannot forge it.
 *
 * @internal
 */
import { resolveImportDirective } from 'internal:realm-native';

const builtinOptions = new WeakSet<object>();
const MAX_REMAP_DEPTH = 64;

/**
 * Mark entrypoint options as authored by a builtin, exempting their entry from
 * the caller-authority check. Returns `options` for inline use.
 *
 * @internal
 */
export function builtinEntry<T extends object>(options: T): T {
  builtinOptions.add(options);
  return options;
}

/**
 * Whether `options` was marked by `builtinEntry()`.
 *
 * @internal
 */
export function isBuiltinEntry(options: object): boolean {
  return builtinOptions.has(options);
}

/** Every identity an import rule may name for one entry specifier. */
function identities(spec: string, cwd: string): string[] {
  if (spec.startsWith('file://')) {
    try {
      return [spec, decodeURIComponent(new URL(spec).pathname)];
    } catch {
      return [spec];
    }
  }
  let path: string | undefined;
  if (spec.startsWith('/')) path = spec;
  else if (spec.startsWith('./') || spec.startsWith('../'))
    path = new URL(spec, `file://${cwd.endsWith('/') ? cwd : `${cwd}/`}`).pathname;
  if (path === undefined) return [spec];
  const url = new URL(`file://${path}`).href;
  return [...new Set([spec, path, url])];
}

type Directive = { type: string; target?: string };

/** An import rule as accepted by `fino:realm`, before wire normalisation. @internal */
export interface EntryRule {
  from?: string;
  pattern: string;
  directive: unknown;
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
    if ('type' in d) return d as { type: string; [k: string]: unknown };
  }
  return { type: 'inherit' };
}

/**
 * Normalise a rule array to the plain values accepted by native bridges.
 *
 * @internal
 */
export function normaliseRules(rules: readonly EntryRule[]): Record<string, unknown>[] {
  return rules.map((r) => ({
    ...(r.from !== undefined ? { from: r.from } : {}),
    pattern: r.pattern,
    directive: normaliseDirective(r.directive),
  }));
}

const DEFINED = new Set(['source', 'facade', 'installed']);

/**
 * Refuse an entry the caller may not import itself.
 *
 * `overrides` are the rules the new Realm adds to the caller's own; they
 * decide only what the entry name resolves to. `cwd` anchors relative
 * paths so path and `file:` URL rules both apply.
 *
 * @internal
 */
export function assertEntryAuthority(
  label: string,
  entry: string,
  overrides: readonly EntryRule[],
  cwd: string,
): void {
  const rules = normaliseRules(overrides);
  let spec = entry;
  for (let depth = 0; depth <= MAX_REMAP_DEPTH; depth++) {
    if (spec.startsWith('internal:')) {
      throw new Error(
        `${label} — entry '${entry}' resolves to private builtin '${spec}'; only runtime builtins may start from it`,
      );
    }
    let next: string | undefined;
    let defined = false;
    let blocked = false;
    for (const identity of identities(spec, cwd)) {
      const merged = resolveImportDirective(identity, rules) as Directive;
      if (merged.type === 'remap' && merged.target !== undefined) {
        next = merged.target;
        break;
      }
      if (DEFINED.has(merged.type)) defined = true;
      else if ((resolveImportDirective(identity, []) as Directive).type === 'block') blocked = true;
    }
    if (next !== undefined) {
      spec = next;
      continue;
    }
    if (blocked && !defined) {
      throw new Error(`${label} — entry '${entry}' is blocked for the caller`);
    }
    return;
  }
  throw new Error(`${label} — entry '${entry}' exceeds the maximum remap depth`);
}
