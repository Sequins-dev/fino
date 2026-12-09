---
weight: 15
---
# Import Capabilities

Every import a child realm makes is evaluated against an ordered rule list. Rules come from two sources: the parent's own rules (which the child inherits), and child-specific overrides supplied at construction time. The child's overrides are appended after the parent's, so they can narrow permissions but cannot escalate past what the parent already allows.

## Building an import map

`ImportMap.deny()` starts from a block-all baseline and opens specific exceptions:

```ts
import { Realm, ImportMap } from 'fino:realm';

const realm = new Realm({
  entry: './worker.ts',
  overrides: ImportMap.deny([
    { pattern: 'fino:file/path', directive: 'inherit' },
    { pattern: 'fino:context',   directive: 'inherit' },
  ]),
});
```

This child can import `fino:file/path` and `fino:context`. Every other specifier is blocked, including all other `fino:*` modules.

`ImportMap.inherit()` starts from an inherit-all baseline and blocks specifics:

```ts
const realm = new Realm({
  entry: './worker.ts',
  overrides: ImportMap.inherit([
    { pattern: 'fino:process', directive: 'block' },
  ]),
});
```

This child inherits everything the parent can import, except `fino:process`.

Use `deny` when you want a tight allowlist — the child gets only what you explicitly permit. Use `inherit` when the child is trusted and you only need to remove a few capabilities.

## Rule evaluation — last match wins

Rules are evaluated in order and the last matching rule determines the outcome. Put your broad baseline first and specific overrides after it:

```ts
ImportMap.inherit([
  { pattern: 'fino:*',   directive: 'block' },    // block all fino: modules...
  { pattern: 'fino:ffi', directive: 'inherit' },  // ...except ffi (last match wins)
])
```

If you reverse the order, the broad block would apply last and win over the specific inherit.

`ImportMap.deny(overrides)` is equivalent to `new ImportMap([{ pattern: '*', directive: 'block' }, ...overrides])`. `ImportMap.inherit(overrides)` is equivalent to `new ImportMap([{ pattern: '*', directive: 'inherit' }, ...overrides])`. You can construct an `ImportMap` directly when you need precise control over the rule list.

## Directives

The `directive` field in each rule is one of:

- `'inherit'` — fall back to the parent's rule for this specifier. The effective behavior depends on whatever the parent allows.
- `'block'` — reject the import with a module-not-found error.
- `{ type: 'remap', target: string }` — resolve the import as if the child had imported `target` instead. Useful for aliasing a virtual specifier to a real module.
- `{ type: 'source', code: string, source_map: string }` — inject an in-memory module with the given source text as the result of the import. The source has the authority of the code that wrote the rule, not of a builtin: its own imports, including re-exports and dynamic `import()`, obey this Realm's rules whatever specifier the rule gives it.
- A `Facade` instance — expose a parent-backed virtual module. The runtime normalizes the facade to its wire directive automatically.

## Per-importer targeting with `from`

Each rule has an optional `from` field. When present, the rule only applies when the module initiating the import matches the `from` pattern:

```ts
// Block fino:fs only when imported from a specific module
{ from: 'internal:plugin-host', pattern: 'fino:fs', directive: 'block' }
```

Without `from`, the rule applies regardless of which module is doing the importing. The `from` field accepts the same pattern syntax as `pattern`, including `*` and prefix patterns.

`from` rules shape how modules inside one Realm resolve imports. They are **not an isolation boundary between modules in the same Realm**: those modules share globals, prototypes and the call stack, so code in one can make another module run code on its behalf, for example through a callback, getter or bound function. Attribution is applied fail-closed: a creator with no module identity (`eval`, `new Function`) or a caller-named import with no referrer is bound by every `from`-scoped block, and a Realm a module creates starts with that module's `from`-scoped blocks applied as unscoped blocks. Put code you do not trust in its own Realm.

## Capability narrowing

The runtime enforces that children cannot escalate past what the parent allows. If the parent has blocked a specifier, the child's override list cannot grant access to it — construction throws:

```ts
// Throws at construction if internal:* is blocked in the parent
new Realm({
  overrides: ImportMap.deny([
    { pattern: 'internal:*', directive: { type: 'remap', target: 'internal:realm-native' } },
  ]),
  entry: './worker.ts',
});
```

This is enforced by the Rust-side loader before the child realm is created. There is no way for a JS-level rule to bypass it. The loader reads the rule array by own data properties only — no getter, Proxy trap or `toJSON` runs — and evaluates the parent's rules as the creating module sees them, with every importer-scoped block applied. A child rule that defines or redirects specifiers is accepted only if the parent admits **every** specifier the rule covers: the loader probes one specifier for each way the parent's patterns can treat a name inside the rule's pattern, so allowing `fino:tensor` does not admit a child `fino:tensor*` rule that would redefine the blocked `fino:tensor/io`. A remap target must also be admitted. A `source` or Facade rule that defines one exact name outside `fino:`, `internal:` and file paths is exempt from a deny-all (`*`) baseline, because the child authors that module and re-grants nothing, but not from a block that names it (such as `realm:*`).

Some rules can only be written by runtime builtins: rules that define, remap to or cover an `internal:*` specifier, rules scoped `from` a builtin importer (`fino:*`, `internal:*`, or the child bootstrap), Facades named `internal:*`, and installed-module rules. JavaScript cannot supply them, even from a builtin: a builtin selects a fixed recipe whose entry and leading rules Rust builds (the test worker, and the simulation guest with its fail-closed I/O remaps), and passes the single-use token for it. A recipe's entry is loaded from the builtin registry and cannot be remapped.

A Realm's entry is imported with the authority of the module that created the Realm. Names the child's own `source`, Facade or remap rules define are honored; everything else must be something the creator could import under its Realm's rules, evaluated for that creating module. File entries are checked after resolution, including extension probing and the symlink target. `internal:*` entries are refused unless they come from a runtime recipe. `fino:sim` imports its `entry` inside the simulated Realm with user authority.

Remote Realms are a weaker boundary: the worker re-checks the entry and rules against its own Realm, but does not know the requesting Realm's rules. Granting `fino:cluster` delegates the authority of every worker the Realm can reach.

Import authority belongs to each compiled module, not to its specifier. Only builtins embedded in the runtime may import other builtins past a Block rule; modules synthesized from a `source` rule, a Facade body, or a `SyntheticModule` are evaluated with the import rules of the Realm whose map defined them.

## Import inheritance

Child realms inherit the parent's import rules by default. You do not need to
re-declare filesystem or network facades in every child: the parent's rules flow
down unless the child's import map narrows or replaces them.
