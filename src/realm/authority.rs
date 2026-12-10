//! Child Realm authorization: rule validation, entry recipes, and grants.
//!
//! Builtins run in the same Realm as the user code that calls them and share
//! its prototypes and globals, so no JavaScript-built value carries authority
//! here and nothing in this module calls back into tamperable JavaScript:
//!
//! - rule arrays are read by own data properties only ([`read_rules`]);
//! - runtime-authorized Realms come from fixed recipes whose entry and leading
//!   rules Rust builds ([`EntryRecipe`]), selected by a single-use token;
//! - `authorizeRealm` validates everything once and issues an opaque grant
//!   that the Realm-creation natives spend.
//!
//! Importer-scoped (`from`) rules are applied fail-closed but are not an
//! isolation boundary between modules of one Realm: attribution comes from the
//! JavaScript stack, which code in that Realm can influence. Realms are the
//! isolation unit.

use ::v8;
use std::borrow::Cow;

use crate::state::{
    EntryAuthority, EntryGrant, EntryPolicy, EntryRecipe, ImportDirective, ImportPattern,
    ImportRule, creator_view, get_state, resolve_directive, resolve_directive_ignoring_blocks,
    unattributed_rules,
};

/// A failure while authorizing: either a JavaScript exception is already
/// pending on the scope, or a message the caller should throw.
pub(crate) enum ChildRulesError {
    Thrown,
    Message(String),
}

impl From<String> for ChildRulesError {
    fn from(message: String) -> Self {
        Self::Message(message)
    }
}

impl From<&str> for ChildRulesError {
    fn from(message: &str) -> Self {
        Self::Message(message.to_string())
    }
}

impl ChildRulesError {
    /// Throw `prefix: message` unless an exception is already pending.
    pub(crate) fn throw(self, scope: &mut v8::PinScope, prefix: &str) {
        if let Self::Message(message) = self {
            crate::v8util::throw_error(scope, &format!("{prefix}: {message}"));
        }
    }
}

// ---------------------------------------------------------------------------
// Reading caller data without running JavaScript
// ---------------------------------------------------------------------------

const MAX_DEPTH: usize = 16;
const MAX_VALUES: usize = 1 << 16;

fn name<'s>(scope: &mut v8::PinScope<'s, '_>, text: &str) -> Option<v8::Local<'s, v8::Name>> {
    v8::String::new(scope, text).map(Into::into)
}

/// Convert plain data to JSON by own data properties alone. Proxies, accessor
/// properties and sparse arrays are refused, so no trap, getter, `toJSON` or
/// prototype hook runs while authority is being computed.
fn read_value(
    scope: &mut v8::PinScope,
    value: v8::Local<v8::Value>,
    depth: usize,
    budget: &mut usize,
) -> Result<serde_json::Value, ChildRulesError> {
    if depth > MAX_DEPTH {
        return Err("import rules are nested too deeply".into());
    }
    *budget = budget.checked_sub(1).ok_or("import rules are too large")?;
    if value.is_null_or_undefined() {
        return Ok(serde_json::Value::Null);
    }
    if value.is_string() {
        return Ok(serde_json::Value::String(value.to_rust_string_lossy(scope)));
    }
    if value.is_boolean() {
        return Ok(serde_json::Value::Bool(value.is_true()));
    }
    if value.is_number() {
        let number = value.number_value(scope).ok_or(ChildRulesError::Thrown)?;
        return Ok(serde_json::Number::from_f64(number)
            .map(serde_json::Value::Number)
            .unwrap_or(serde_json::Value::Null));
    }
    if value.is_proxy() || !value.is_object() || value.is_function() {
        return Err("import rules must be plain data".into());
    }
    let object: v8::Local<v8::Object> = value
        .try_into()
        .map_err(|_| "import rules must be plain data")?;
    let names = object
        .get_own_property_names(
            scope,
            v8::GetPropertyNamesArgs {
                mode: v8::KeyCollectionMode::OwnOnly,
                property_filter: v8::PropertyFilter::ONLY_ENUMERABLE
                    | v8::PropertyFilter::SKIP_SYMBOLS,
                index_filter: v8::IndexFilter::IncludeIndices,
                key_conversion: v8::KeyConversionMode::ConvertToString,
            },
        )
        .ok_or(ChildRulesError::Thrown)?;
    let get_key = name(scope, "get").ok_or(ChildRulesError::Thrown)?;
    let set_key = name(scope, "set").ok_or(ChildRulesError::Thrown)?;
    let value_key = name(scope, "value").ok_or(ChildRulesError::Thrown)?;
    let mut fields = serde_json::Map::new();
    for index in 0..names.length() {
        let key = names
            .get_index(scope, index)
            .ok_or(ChildRulesError::Thrown)?;
        let key: v8::Local<v8::Name> = key.try_into().map_err(|_| "invalid import rule key")?;
        // The descriptor is a fresh object V8 creates; its own `value` is read
        // without consulting any prototype.
        let descriptor = object
            .get_own_property_descriptor(scope, key)
            .ok_or(ChildRulesError::Thrown)?;
        let descriptor: v8::Local<v8::Object> = descriptor
            .try_into()
            .map_err(|_| "invalid import rule property")?;
        let accessor = descriptor
            .has_own_property(scope, get_key)
            .ok_or(ChildRulesError::Thrown)?
            || descriptor
                .has_own_property(scope, set_key)
                .ok_or(ChildRulesError::Thrown)?;
        if accessor {
            return Err("import rules may not use accessor properties".into());
        }
        let field = descriptor
            .get(scope, value_key.into())
            .ok_or(ChildRulesError::Thrown)?;
        if !value.is_array() && field.is_undefined() {
            continue;
        }
        let text = key.to_rust_string_lossy(scope);
        fields.insert(text, read_value(scope, field, depth + 1, budget)?);
    }
    if value.is_array() {
        let array: v8::Local<v8::Array> = value.try_into().map_err(|_| "invalid array")?;
        let length = array.length() as usize;
        let mut items = Vec::with_capacity(length.min(1024));
        for index in 0..length {
            let item = fields
                .remove(&index.to_string())
                .ok_or("import rule arrays may not be sparse")?;
            items.push(item);
        }
        if !fields.is_empty() {
            return Err("import rule arrays may not carry extra properties".into());
        }
        return Ok(serde_json::Value::Array(items));
    }
    Ok(serde_json::Value::Object(fields))
}

/// Read a child rule array, or the legacy JSON string form, exactly once and
/// without running JavaScript.
pub(crate) fn read_rules(
    scope: &mut v8::PinScope,
    value: v8::Local<v8::Value>,
) -> Result<Vec<ImportRule>, ChildRulesError> {
    if value.is_null_or_undefined() {
        return Ok(Vec::new());
    }
    let json = if value.is_string() {
        let text = value.to_rust_string_lossy(scope);
        if text.is_empty() {
            return Ok(Vec::new());
        }
        serde_json::from_str(&text).map_err(|e| format!("invalid import rules JSON: {e}"))?
    } else {
        read_value(scope, value, 0, &mut MAX_VALUES.clone())?
    };
    if json.is_null() {
        return Ok(Vec::new());
    }
    serde_json::from_value(json).map_err(|e| format!("invalid import rules: {e}").into())
}

/// Read an optional JSON payload (`undefined`/`null` → `Ok(None)`) without
/// running JavaScript hooks (`toJSON`, getters, Proxies, or prototype lookup).
/// Strings are accepted verbatim; plain objects/arrays are serialized from own
/// data properties only.
pub(crate) fn read_optional_json_string(
    scope: &mut v8::PinScope,
    value: v8::Local<v8::Value>,
) -> Result<Option<String>, ChildRulesError> {
    if value.is_null_or_undefined() {
        return Ok(None);
    }
    if value.is_string() {
        return Ok(Some(value.to_rust_string_lossy(scope)));
    }
    let json = read_value(scope, value, 0, &mut MAX_VALUES.clone())?;
    let serialized =
        serde_json::to_string(&json).map_err(|e| format!("invalid bootstrap data JSON: {e}"))?;
    Ok(Some(serialized))
}

/// A string argument, refusing every other type rather than coercing it.
fn string_arg(
    scope: &mut v8::PinScope,
    value: v8::Local<v8::Value>,
    what: &str,
) -> Result<String, ChildRulesError> {
    if !value.is_string() {
        return Err(format!("{what} must be a string").into());
    }
    Ok(value.to_rust_string_lossy(scope))
}

// ---------------------------------------------------------------------------
// Rule validation
// ---------------------------------------------------------------------------

/// Intersection of the import map's exact, prefix and catch-all patterns.
pub(crate) fn intersect_pattern(a: &ImportPattern, b: &ImportPattern) -> Option<ImportPattern> {
    use ImportPattern::*;
    match (a, b) {
        (CatchAll, _) => Some(b.clone()),
        (_, CatchAll) => Some(a.clone()),
        (Exact(value), _) if b.matches(value) => Some(a.clone()),
        (_, Exact(value)) if a.matches(value) => Some(b.clone()),
        (Prefix(a), Prefix(b)) if a.starts_with(b.as_str()) => Some(Prefix(a.clone())),
        (Prefix(a), Prefix(b)) if b.starts_with(a.as_str()) => Some(Prefix(b.clone())),
        _ => None,
    }
}

/// Inherit selects the parent's effective policy, not the host's native module.
/// Clip the parent rule list to this child rule's scope, preserving ordering and
/// referrer restrictions.
fn append_inherited(merged: &mut Vec<ImportRule>, parent: &[ImportRule], child: &ImportRule) {
    merged.push(child.clone());
    for rule in parent {
        let Some(pattern) = intersect_pattern(&child.pattern, &rule.pattern) else {
            continue;
        };
        let Some(from) = intersect_pattern(
            child.from.as_ref().unwrap_or(&ImportPattern::CatchAll),
            rule.from.as_ref().unwrap_or(&ImportPattern::CatchAll),
        ) else {
            continue;
        };
        merged.push(ImportRule {
            pattern,
            from: (!matches!(from, ImportPattern::CatchAll)).then_some(from),
            directive: rule.directive.clone(),
        });
    }
}

/// Specifiers whose modules builtins import. Defining or redirecting one would
/// hand builtin code a module authored by the rule's writer.
pub(crate) fn names_builtin_or_file(spec: &str) -> bool {
    spec.starts_with("fino:")
        || spec.starts_with("internal:")
        || spec.starts_with("internal/")
        || spec.starts_with("file:")
        || spec.starts_with('/')
}

/// Whether `pattern` can match an `internal:*` specifier.
fn covers_internal(pattern: &ImportPattern) -> bool {
    match pattern {
        ImportPattern::Exact(value) => value.starts_with("internal:"),
        ImportPattern::Prefix(prefix) => {
            prefix.starts_with("internal:") || "internal:".starts_with(prefix.as_str())
        }
        ImportPattern::CatchAll => true,
    }
}

/// Whether a `from` pattern can select a builtin importer (`fino:*`,
/// `internal:*`, or the child bootstrap), as opposed to user modules.
fn from_selects_builtins(pattern: &ImportPattern) -> bool {
    const NAMESPACES: [&str; 3] = ["fino:", "internal:", "internal/"];
    match pattern {
        ImportPattern::Exact(value) => NAMESPACES.iter().any(|ns| value.starts_with(ns)),
        ImportPattern::Prefix(prefix) => NAMESPACES
            .iter()
            .any(|ns| prefix.starts_with(ns) || ns.starts_with(prefix.as_str())),
        // An unscoped rule; equivalent to omitting `from`.
        ImportPattern::CatchAll => false,
    }
}

/// Rules only the runtime may author: they redirect or replace private
/// modules, or target builtin importers specifically.
fn check_unprivileged(rule: &ImportRule) -> Result<(), String> {
    if matches!(
        rule.directive,
        ImportDirective::Block | ImportDirective::Inherit
    ) {
        return Ok(());
    }
    if rule.from.as_ref().is_some_and(from_selects_builtins) {
        return Err(format!(
            "child import rule scoped from builtin importer {:?} requires builtin authority",
            rule.from
        ));
    }
    if covers_internal(&rule.pattern) {
        return Err(format!(
            "child import rule ({:?}) replaces private builtins and requires builtin authority",
            rule.pattern
        ));
    }
    match &rule.directive {
        ImportDirective::Remap { target } if target.starts_with("internal:") => Err(format!(
            "child Remap to private builtin '{target}' requires builtin authority"
        )),
        ImportDirective::Facade(spec) if spec.specifier.starts_with("internal:") => Err(format!(
            "Facade specifier '{}' names a private builtin",
            spec.specifier
        )),
        ImportDirective::Installed { .. } => {
            Err("installed-module rules are created only by SyntheticModule".to_string())
        }
        _ => Ok(()),
    }
}

fn pattern_text(pattern: &ImportPattern) -> Option<&str> {
    match pattern {
        ImportPattern::Exact(value) | ImportPattern::Prefix(value) => Some(value),
        ImportPattern::CatchAll => None,
    }
}

/// A specifier extending `prefix` by one character that no rule pattern uses
/// at that position, so it matches exactly the prefix rules that `prefix`
/// itself matches and no exact rule.
fn fresh(prefix: &str, rules: &[ImportRule]) -> String {
    let used: Vec<char> = rules
        .iter()
        .filter_map(|rule| pattern_text(&rule.pattern))
        .filter_map(|text| text.strip_prefix(prefix)?.chars().next())
        .collect();
    let next = (1u32..)
        .filter_map(char::from_u32)
        .find(|c| !used.contains(c))
        .unwrap_or('\u{10FFFF}');
    format!("{prefix}{next}")
}

/// Specifiers covering every distinct way `rules` can treat a specifier that
/// `pattern` matches. Rule matching depends only on which exact pattern a
/// specifier equals and which prefixes it starts with, so one point per
/// pattern string within `pattern`, plus a fresh extension of each prefix,
/// visits every class.
fn probe_points(pattern: &ImportPattern, rules: &[ImportRule]) -> Vec<String> {
    let base = match pattern {
        ImportPattern::Exact(value) => return vec![value.clone()],
        ImportPattern::Prefix(prefix) => prefix.as_str(),
        ImportPattern::CatchAll => "",
    };
    let mut points = vec![base.to_string(), fresh(base, rules)];
    for rule in rules {
        match &rule.pattern {
            ImportPattern::Exact(value) if value.starts_with(base) => points.push(value.clone()),
            ImportPattern::Prefix(prefix) if prefix.starts_with(base) => {
                points.push(prefix.clone());
                points.push(fresh(prefix, rules));
            }
            _ => {}
        }
    }
    points.retain(|point| pattern.matches(point));
    points
}

/// The first specifier `pattern` covers that unscoped `rules` block, if any.
pub(crate) fn first_blocked(rules: &[ImportRule], pattern: &ImportPattern) -> Option<String> {
    probe_points(pattern, rules).into_iter().find(|point| {
        matches!(
            resolve_directive(rules, None, point),
            Some(ImportDirective::Block)
        )
    })
}

/// Capability narrowing for one child rule against the parent's unattributed
/// rules: the rule may define or redirect only specifiers the parent admits
/// everywhere it applies. A `source` or Facade rule defining one exact name
/// outside the builtin and file namespaces is exempt from a deny-all
/// (catch-all) baseline, because the child authors that module and it carries
/// the child's authority, but not from a block that names it.
fn narrowing_check(view: &[ImportRule], rule: &ImportRule) -> Result<(), String> {
    let defines_private_name = matches!(
        rule.directive,
        ImportDirective::Source { .. } | ImportDirective::Facade(..)
    ) && matches!(&rule.pattern, ImportPattern::Exact(name) if !names_builtin_or_file(name));
    let blocks: Cow<[ImportRule]> = if defines_private_name {
        Cow::Owned(
            view.iter()
                .filter(|r| {
                    !(matches!(r.pattern, ImportPattern::CatchAll)
                        && matches!(r.directive, ImportDirective::Block))
                })
                .cloned()
                .collect(),
        )
    } else {
        Cow::Borrowed(view)
    };
    if let Some(point) = first_blocked(&blocks, &rule.pattern) {
        return Err(format!(
            "child import rule ({:?}) escalates past parent block on '{point}'",
            rule.pattern
        ));
    }
    if let ImportDirective::Remap { target } = &rule.directive
        && matches!(
            resolve_directive(view, None, target),
            Some(ImportDirective::Block)
        )
    {
        return Err(format!(
            "child Remap to '{target}' escalates past parent block on that specifier"
        ));
    }
    Ok(())
}

/// Fail-closed I/O families the simulator remaps, from the registered
/// `internal:guest/io/*` builtins.
fn sim_families() -> Vec<&'static str> {
    crate::loader::guest_io_families()
}

/// Simulated I/O families that are never imported during `internal:bootstrap`
/// and therefore may be replaced by caller-supplied `Source` modules in a
/// simulation without running untrusted code before bootstrap and
/// `internal:sim/guest` finish installing hermetic globals.
const NON_BOOTSTRAP_SIM_FAMILIES: &[&str] = &["terminal", "pty", "watch"];

/// A harness replacing one non-bootstrap simulated I/O family with module
/// source. The source runs with user authority after `internal:bootstrap` and
/// `internal:sim/guest` have locked down globals. Bootstrap-imported families
/// (`process`, `cwd`, `stream`, `spawn`, `security`, `socket`, `file`) are
/// never admitted as inline `Source`.
fn is_sim_family_source(rule: &ImportRule) -> bool {
    rule.from.is_none()
        && matches!(rule.directive, ImportDirective::Source { .. })
        && matches!(&rule.pattern, ImportPattern::Exact(spec)
        if spec.strip_prefix("internal:io/").is_some_and(|f| {
            NON_BOOTSTRAP_SIM_FAMILIES.contains(&f) && sim_families().contains(&f)
        }))
}

/// Merge child rules after the parent's so last-match-wins lets the child
/// override any pattern it names. The first `privileged` rules come from a
/// runtime recipe and skip validation; every later rule must narrow the parent
/// and may not touch private builtins (except a non-bootstrap sim family
/// source when `family_sources`). A later inherit-all drops only the caller's
/// own rules, and post-recipe `Inherit` rules preserve every recipe replacement
/// and restriction.
pub(crate) fn merge_child_rules(
    parent: &[ImportRule],
    child_rules: Vec<ImportRule>,
    privileged: usize,
    family_sources: bool,
) -> Result<Vec<ImportRule>, String> {
    let view = unattributed_rules(parent);
    let mut merged = parent.to_vec();
    let mut privileged_end = merged.len();
    // Baseline for post-recipe non-catch-all `Inherit` rules: `parent` plus
    // every privileged rule except an unscoped catch-all `Block("*")` (the
    // `SimGuest` deny-all default, which callers punch explicit `inherit`
    // holes into while keeping `parent`'s rules and every recipe remap/block).
    let mut inherit_baseline: Vec<ImportRule> = Vec::new();
    for (index, rule) in child_rules.into_iter().enumerate() {
        if index == privileged {
            privileged_end = merged.len();
            inherit_baseline = parent.to_vec();
            for r in &merged[parent.len()..privileged_end] {
                let is_default_deny = r.from.is_none()
                    && matches!(r.pattern, ImportPattern::CatchAll)
                    && matches!(r.directive, ImportDirective::Block);
                if !is_default_deny {
                    inherit_baseline.push(r.clone());
                }
            }
        }
        let unscoped = rule
            .from
            .as_ref()
            .is_none_or(|p| matches!(p, ImportPattern::CatchAll));
        let inherit_all = unscoped && matches!(rule.pattern, ImportPattern::CatchAll);
        if matches!(rule.directive, ImportDirective::Inherit) {
            if inherit_all {
                if index < privileged {
                    merged = parent.to_vec();
                } else {
                    merged.truncate(privileged_end);
                }
            } else if index < privileged {
                append_inherited(&mut merged, parent, &rule);
            } else if matches!(rule.pattern, ImportPattern::CatchAll) {
                // Scoped catch-all inherit (e.g. `{ from: 'x', pattern: '*', directive: 'inherit' }`)
                // clips against the full privileged baseline, including any recipe deny-all.
                let baseline = merged[..privileged_end].to_vec();
                append_inherited(&mut merged, &baseline, &rule);
            } else {
                append_inherited(&mut merged, &inherit_baseline, &rule);
            }
            continue;
        }
        let exempt = index < privileged || (family_sources && is_sim_family_source(&rule));
        if !exempt {
            check_unprivileged(&rule)?;
            if !matches!(rule.directive, ImportDirective::Block) {
                narrowing_check(&view, &rule)?;
            }
        }
        merged.push(rule);
    }
    Ok(merged)
}

// ---------------------------------------------------------------------------
// Creator attribution
// ---------------------------------------------------------------------------

/// Identity of the innermost non-builtin module on the JavaScript stack.
/// Anything unexpected yields `None`, which binds the Realm by every scoped
/// block (see [`unattributed_rules`]).
fn creator_identity(scope: &mut v8::PinScope) -> Option<String> {
    const FRAME_LIMIT: usize = 512;
    let trace = v8::StackTrace::current_stack_trace(scope, FRAME_LIMIT)?;
    let count = trace.get_frame_count();
    let state_rc = get_state(scope);
    for index in 0..count {
        let frame = trace.get_frame(scope, index)?;
        let id = i32::try_from(frame.get_script_id()).ok()?;
        let st = state_rc.borrow();
        if st.module_authority.get(&id) == Some(&crate::state::ImportAuthority::Builtin) {
            continue;
        }
        return crate::loader::module_identity(&st, id);
    }
    None
}

// ---------------------------------------------------------------------------
// Recipes, tokens and grants
// ---------------------------------------------------------------------------

fn rule(pattern: ImportPattern, directive: ImportDirective) -> ImportRule {
    ImportRule {
        from: None,
        pattern,
        directive,
    }
}

const STDIO: &str = "internal:io/stdio";
const VIRTUAL_STDIO: &str = "internal:runtime/virtual-stdio";

/// The entry, leading rules, authority and family-source allowance a recipe
/// stands for.
fn recipe_parts(recipe: EntryRecipe) -> (String, Vec<ImportRule>, EntryAuthority, bool) {
    match recipe {
        // Test Realms get virtual standard output (see
        // `internal:runtime/virtual-stdio`'s `virtualStdioRules`), which the
        // Realms they create inherit.
        EntryRecipe::TestWorker => (
            "internal:test-worker".to_string(),
            vec![rule(
                ImportPattern::Exact(STDIO.to_string()),
                ImportDirective::Remap {
                    target: VIRTUAL_STDIO.to_string(),
                },
            )],
            EntryAuthority::TestWorker,
            false,
        ),
        EntryRecipe::WasmPoolWorker => (
            "internal:wasm/pool-worker".to_string(),
            Vec::new(),
            EntryAuthority::Runtime,
            false,
        ),
        EntryRecipe::SimGuest { entry } => {
            let mut rules = vec![
                rule(ImportPattern::CatchAll, ImportDirective::Block),
                rule(
                    ImportPattern::Exact("internal:runtime/loop".to_string()),
                    ImportDirective::Inherit,
                ),
                rule(
                    ImportPattern::Exact(crate::state::fs_form(&entry, false).into_owned()),
                    ImportDirective::Inherit,
                ),
                // Virtual standard output only if the simulating Realm has it;
                // otherwise this clips to the parent's block, which builtins
                // pass, and the guest writes the host descriptors.
                rule(
                    ImportPattern::Exact(STDIO.to_string()),
                    ImportDirective::Inherit,
                ),
            ];
            for family in sim_families() {
                rules.push(rule(
                    ImportPattern::Exact(format!("internal:io/{family}")),
                    ImportDirective::Remap {
                        target: format!("internal:guest/io/{family}"),
                    },
                ));
            }
            (
                "internal:sim/guest".to_string(),
                rules,
                EntryAuthority::SimGuest,
                true,
            )
        }
        EntryRecipe::DeniedHost { entry } => {
            let mut rules = Vec::new();
            for family in sim_families() {
                rules.push(rule(
                    ImportPattern::Exact(format!("internal:io/{family}")),
                    ImportDirective::Remap {
                        target: format!("internal:guest/io/{family}"),
                    },
                ));
            }
            rules.push(rule(
                ImportPattern::Exact("internal:broadcast".to_string()),
                ImportDirective::Remap {
                    target: "internal:denied/broadcast".to_string(),
                },
            ));
            rules.push(rule(
                ImportPattern::Exact("internal:realm-native".to_string()),
                ImportDirective::Remap {
                    target: "internal:denied/realm-native".to_string(),
                },
            ));
            rules.push(rule(
                ImportPattern::Exact("internal:runtime/libc".to_string()),
                ImportDirective::Remap {
                    target: "internal:runtime/untrusted-libc".to_string(),
                },
            ));
            (entry, rules, EntryAuthority::Creator, false)
        }
        EntryRecipe::TestRules { entry, rules } => (entry, rules, EntryAuthority::Creator, false),
    }
}

fn random_id() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    if unsafe { libc::getentropy(bytes.as_mut_ptr().cast(), bytes.len()) } != 0 {
        return Err("no entropy available".to_string());
    }
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn mint(
    scope: &mut v8::PinScope,
    args: &v8::FunctionCallbackArguments,
) -> Result<String, ChildRulesError> {
    let kind = string_arg(scope, args.get(0), "recipe kind")?;
    let recipe = match kind.as_str() {
        "test-worker" => {
            let authority = get_state(scope).borrow().entry_policy.authority;
            if !matches!(authority, EntryAuthority::TestWorker | EntryAuthority::Host) {
                return Err("test-worker tokens may be minted only by the test runner".into());
            }
            EntryRecipe::TestWorker
        }
        "wasm-pool-worker" => EntryRecipe::WasmPoolWorker,
        "sim-guest" => EntryRecipe::SimGuest {
            entry: string_arg(scope, args.get(1), "simulation entry")?,
        },
        "denied-host" => EntryRecipe::DeniedHost {
            entry: string_arg(scope, args.get(1), "entry")?,
        },
        "test-rules" => {
            let authority = get_state(scope).borrow().entry_policy.authority;
            if !matches!(authority, EntryAuthority::TestWorker | EntryAuthority::Host) {
                return Err("test-rules tokens may be minted only by the test runner".into());
            }
            EntryRecipe::TestRules {
                entry: string_arg(scope, args.get(1), "entry")?,
                rules: read_rules(scope, args.get(2))?,
            }
        }
        _ => return Err(format!("unknown entry recipe '{kind}'").into()),
    };
    let id = random_id()?;
    get_state(scope)
        .borrow_mut()
        .entry_tokens
        .insert(id.clone(), recipe);
    Ok(id)
}

/// `mintEntryToken(kind, entry?, rules?)` — select a runtime recipe for one
/// Realm creation. Only builtins can import this; the returned id is random
/// and single-use.
pub(crate) fn mint_entry_token(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    match mint(scope, &args) {
        Ok(id) => {
            if let Some(value) = v8::String::new(scope, &id) {
                rv.set(value.into());
            }
        }
        Err(error) => error.throw(scope, "mintEntryToken"),
    }
}

/// `releaseEntryToken(token)` — discard an unspent token.
pub(crate) fn release_entry_token(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let token = args.get(0);
    if token.is_string() {
        let id = token.to_rust_string_lossy(scope);
        get_state(scope).borrow_mut().entry_tokens.remove(&id);
    }
}

/// Authorize one entry and rule list for Realm creation by the calling module.
fn authorize(
    scope: &mut v8::PinScope,
    args: &v8::FunctionCallbackArguments,
) -> Result<EntryGrant, ChildRulesError> {
    let entry_arg = args.get(0);
    let entry = if entry_arg.is_null_or_undefined() {
        String::new()
    } else {
        string_arg(scope, entry_arg, "entry")?
    };
    let token_arg = args.get(2);
    let reusable = args.get(3).is_true();
    let mut child_rules = Vec::new();
    let mut privileged = 0;
    let mut family_sources = false;
    let mut allow_bootstrap_source = false;
    let mut authority = EntryAuthority::Creator;
    if !token_arg.is_null_or_undefined() {
        let id = string_arg(scope, token_arg, "entry token")?;
        let recipe = get_state(scope)
            .borrow_mut()
            .entry_tokens
            .remove(&id)
            .ok_or("unknown or spent entry token")?;
        allow_bootstrap_source = matches!(recipe, EntryRecipe::TestRules { .. });
        let (recipe_entry, prefix, recipe_authority, families) = recipe_parts(recipe);
        if recipe_entry != entry {
            return Err("entry token was minted for a different entry".into());
        }
        if reusable && recipe_authority.is_runtime() {
            return Err("a runtime-authorized Realm cannot be recreated".into());
        }
        privileged = prefix.len();
        child_rules = prefix;
        authority = recipe_authority;
        family_sources = families;
    }
    child_rules.extend(read_rules(scope, args.get(1))?);
    let importer = creator_identity(scope);
    let (parent_rules, parent_layers) = {
        let state_rc = get_state(scope);
        let st = state_rc.borrow();
        (
            st.import_rules.clone(),
            st.entry_policy.effective_layers(st.import_rules.len()),
        )
    };
    let base = creator_view(&parent_rules, importer.as_deref());
    let mut inherited_layers = parent_layers;
    if !base.is_empty() && inherited_layers.last().copied() != Some(base.len()) {
        inherited_layers.push(base.len());
    }
    let rules = merge_child_rules(&base, child_rules, privileged, family_sources)?;
    Ok(EntryGrant {
        entry,
        rules,
        policy: EntryPolicy {
            authority,
            inherited_rules: base.len(),
            inherited_layers,
            importer: (authority == EntryAuthority::Creator)
                .then_some(importer)
                .flatten(),
            allow_bootstrap_source,
        },
        reusable,
    })
}

/// `authorizeRealm(entry, rules, entryToken?, reusable?)` — validate a Realm's
/// entry and rules for the calling module and return an opaque grant for the
/// creation natives. A reusable grant recreates the same Realm on reload.
pub(crate) fn authorize_realm(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let grant = match authorize(scope, &args) {
        Ok(grant) => grant,
        Err(error) => {
            error.throw(scope, "authorizeRealm");
            return;
        }
    };
    let id = match random_id() {
        Ok(id) => id,
        Err(error) => {
            crate::v8util::throw_error(scope, &format!("authorizeRealm: {error}"));
            return;
        }
    };
    get_state(scope)
        .borrow_mut()
        .entry_grants
        .insert(id.clone(), grant);
    if let Some(value) = v8::String::new(scope, &id) {
        rv.set(value.into());
    }
}

/// Spend (or, if reusable, use) the grant a creation native was given for
/// `entry`, returning the merged rules and entry policy it authorized.
pub(crate) fn take_grant(
    scope: &mut v8::PinScope,
    grant_arg: v8::Local<v8::Value>,
    entry: &str,
) -> Result<(Vec<ImportRule>, EntryPolicy), ChildRulesError> {
    let id = string_arg(scope, grant_arg, "Realm grant")?;
    let state_rc = get_state(scope);
    let mut st = state_rc.borrow_mut();
    let grant = st
        .entry_grants
        .get(&id)
        .ok_or("unknown or spent Realm grant")?;
    if grant.entry != entry {
        return Err("Realm grant was issued for a different entry".into());
    }
    let grant = if grant.reusable {
        grant.clone()
    } else {
        st.entry_grants
            .remove(&id)
            .ok_or("unknown or spent Realm grant")?
    };
    Ok((grant.rules, grant.policy))
}

const UNTRUSTED_LIBC: &str = "internal:runtime/untrusted-libc";

/// Stdio forwarding policy for a child Realm's merged rule list:
/// `0` — ignore forwarded `EnvelopeKind.Stdio` frames (virtual stdio inactive);
/// `1` — forward `EnvelopeKind.Stdio` verbatim (trusted virtual-stdio child);
/// `2` — strip terminal control sequences before forwarding (untrusted child
///       with virtual stdio active).
pub(crate) fn stdio_policy_for_rules(rules: &[ImportRule]) -> i32 {
    let has_virtual_stdio = matches!(
        resolve_directive_ignoring_blocks(rules, None, STDIO),
        Some(ImportDirective::Remap { target }) if target == VIRTUAL_STDIO
    );
    if !has_virtual_stdio {
        return 0;
    }
    let untrusted = matches!(
        resolve_directive_ignoring_blocks(rules, None, "internal:runtime/libc"),
        Some(ImportDirective::Remap { target }) if target == UNTRUSTED_LIBC
    );
    if untrusted { 2 } else { 1 }
}

/// `getGrantStdioPolicy(grant)` — return `0`, `1`, or `2` for an unspent grant.
pub(crate) fn get_grant_stdio_policy(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let grant = args.get(0);
    if !grant.is_string() {
        rv.set(v8::Integer::new(scope, 0).into());
        return;
    }
    let id = grant.to_rust_string_lossy(scope);
    let policy = get_state(scope)
        .borrow()
        .entry_grants
        .get(&id)
        .map(|entry| stdio_policy_for_rules(&entry.rules))
        .unwrap_or(0);
    rv.set(v8::Integer::new(scope, policy).into());
}

/// `releaseRealmGrant(grant)` — discard a grant that will not be used again.
pub(crate) fn release_realm_grant(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let grant = args.get(0);
    if grant.is_string() {
        let id = grant.to_rust_string_lossy(scope);
        get_state(scope).borrow_mut().entry_grants.remove(&id);
    }
}

/// `importAsUser(specifier)` — dynamically import a caller-named module with
/// user authority and no referrer, bound by every importer-scoped block.
pub(crate) fn import_as_user(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let spec = match string_arg(scope, args.get(0), "specifier") {
        Ok(spec) => spec,
        Err(error) => {
            error.throw(scope, "importAsUser");
            return;
        }
    };
    if let Some(promise) = crate::loader::import_unattributed_user(scope, &spec) {
        rv.set(promise.into());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn r(pattern: &str, directive: ImportDirective) -> ImportRule {
        rule(ImportPattern::parse(pattern), directive)
    }
    fn block(pattern: &str) -> ImportRule {
        r(pattern, ImportDirective::Block)
    }
    fn inherit(pattern: &str) -> ImportRule {
        r(pattern, ImportDirective::Inherit)
    }
    fn remap(pattern: &str, target: &str) -> ImportRule {
        r(
            pattern,
            ImportDirective::Remap {
                target: target.to_string(),
            },
        )
    }
    fn source(pattern: &str) -> ImportRule {
        r(
            pattern,
            ImportDirective::Source {
                code: String::new(),
                source_map: String::new(),
            },
        )
    }

    #[test]
    fn scoped_inherit_keeps_parent_blocks_and_referrer_policy() {
        let mut allowed = inherit("service:safe");
        allowed.from = Some(ImportPattern::parse("app:trusted*"));
        let parent = vec![block("service:*"), allowed];
        let mut merged = parent.clone();
        merged.push(block("*"));
        append_inherited(&mut merged, &parent, &inherit("service:*"));
        assert!(matches!(
            resolve_directive(&merged, Some("app:trusted/worker"), "service:safe"),
            Some(ImportDirective::Inherit)
        ));
        assert!(matches!(
            resolve_directive(&merged, Some("app:other"), "service:safe"),
            Some(ImportDirective::Block)
        ));
        assert!(matches!(
            resolve_directive(&merged, None, "outside:scope"),
            Some(ImportDirective::Block)
        ));
    }

    #[test]
    fn remaps_to_blocked_targets_are_rejected() {
        let exact = vec![block("internal:realm-native")];
        assert!(
            narrowing_check(&exact, &remap("fino:my-module", "internal:realm-native")).is_err()
        );
        assert!(narrowing_check(&exact, &remap("fino:alias", "fino:ffi")).is_ok());
        let prefix = vec![block("internal:*")];
        assert!(narrowing_check(&prefix, &remap("fino:alias", "internal:foo")).is_err());
        assert!(narrowing_check(&prefix, &remap("*", "internal:anything")).is_err());
    }

    #[test]
    fn catchall_parent_block_rejects_overlapping_definitions() {
        let parent = vec![block("*"), inherit("fino:path")];
        assert!(narrowing_check(&parent, &source("fino:fs")).is_err());
        assert!(narrowing_check(&parent, &source("fino:*")).is_err());
        assert!(narrowing_check(&parent, &remap("x:alias", "fino:fs")).is_err());
        assert!(narrowing_check(&parent, &source("app:module")).is_ok());
        assert!(narrowing_check(&parent, &source("fino:path")).is_ok());
    }

    #[test]
    fn an_allowed_prefix_does_not_admit_its_blocked_submodules() {
        let parent = vec![block("*"), inherit("fino:tensor")];
        assert!(narrowing_check(&parent, &source("fino:tensor*")).is_err());
        assert!(narrowing_check(&parent, &source("fino:tensor")).is_ok());
    }

    #[test]
    fn an_explicit_block_binds_private_names() {
        let parent = vec![block("*"), block("realm:*")];
        assert!(narrowing_check(&parent, &source("realm:source/1.ts")).is_err());
        assert!(narrowing_check(&vec![block("*")], &source("realm:source/1.ts")).is_ok());
    }

    #[test]
    fn importer_scoped_parent_blocks_bind_every_child_rule() {
        let mut scoped = block("fino:fs");
        scoped.from = Some(ImportPattern::parse("app/*"));
        let view = unattributed_rules(&[scoped]);
        assert!(narrowing_check(&view, &source("fino:fs")).is_err());
        assert!(narrowing_check(&view, &remap("x:alias", "fino:fs")).is_err());
        assert!(narrowing_check(&view, &source("fino:path")).is_ok());
    }

    #[test]
    fn intersection_of_patterns() {
        let p = ImportPattern::parse;
        assert_eq!(intersect_pattern(&p("*"), &p("fino:*")), Some(p("fino:*")));
        assert_eq!(
            intersect_pattern(&p("fino:*"), &p("fino:fs")),
            Some(p("fino:fs"))
        );
        assert_eq!(
            intersect_pattern(&p("fino:*"), &p("fino:fs/*")),
            Some(p("fino:fs/*"))
        );
        assert_eq!(intersect_pattern(&p("fino:*"), &p("internal:*")), None);
        assert_eq!(intersect_pattern(&p("fino:fs"), &p("fino:path")), None);
    }

    #[test]
    fn unprivileged_rules_cannot_touch_private_builtins() {
        let mut scoped = source("fino:fs");
        scoped.from = Some(ImportPattern::parse("internal/bootstrap.mjs"));
        let installed = r(
            "app:x",
            ImportDirective::Installed {
                specifier: "app:x".to_string(),
            },
        );
        for bad in [
            source("internal:io/platform"),
            source("intern*"),
            source("*"),
            remap("fino:alias", "internal:guest/io/file"),
            remap("internal:io/file", "fino:fs"),
            scoped,
            installed,
        ] {
            assert!(check_unprivileged(&bad).is_err(), "{bad:?}");
        }
        for ok in [
            block("internal:*"),
            inherit("internal:*"),
            source("app:module"),
            remap("app:alias", "fino:path"),
        ] {
            assert!(check_unprivileged(&ok).is_ok(), "{ok:?}");
        }
    }

    #[test]
    fn privileged_prefix_skips_validation_only_for_its_rules() {
        let parent = vec![block("internal:*")];
        let redirect = remap("internal:io/file", "internal:guest/io/file");
        assert!(merge_child_rules(&parent, vec![redirect.clone()], 1, false).is_ok());
        assert!(merge_child_rules(&parent, vec![redirect.clone()], 0, false).is_err());
        assert!(merge_child_rules(&parent, vec![block("*"), redirect], 1, false).is_err());
    }

    #[test]
    fn a_later_inherit_all_keeps_the_privileged_prefix() {
        let parent = vec![block("internal:*")];
        let merged = merge_child_rules(&parent, vec![block("*"), inherit("*")], 1, false).unwrap();
        assert!(matches!(
            resolve_directive(&merged, None, "fino:fs"),
            Some(ImportDirective::Block)
        ));
        // `from: '*'` is CatchAll and must behave identically to omitted `from`.
        let mut scoped_all = inherit("*");
        scoped_all.from = Some(ImportPattern::CatchAll);
        let merged = merge_child_rules(&parent, vec![block("*"), scoped_all], 1, false).unwrap();
        assert!(matches!(
            resolve_directive(&merged, None, "fino:ffi"),
            Some(ImportDirective::Block)
        ));
        // Scoped `{ from: 'x:evil', pattern: '*', directive: 'inherit' }` must
        // also not punch a wildcard hole through the recipe deny-all.
        let mut narrowed_all = inherit("*");
        narrowed_all.from = Some(ImportPattern::parse("x:evil"));
        let merged = merge_child_rules(&parent, vec![block("*"), narrowed_all], 1, false).unwrap();
        assert!(matches!(
            resolve_directive(&merged, Some("x:evil"), "fino:ffi"),
            Some(ImportDirective::Block)
        ));
    }

    #[test]
    fn post_recipe_inherit_preserves_recipe_remaps_and_allows_explicit_public_inherits() {
        let parent = vec![block("internal:*")];
        let (_, sim_prefix, _, _) = recipe_parts(EntryRecipe::SimGuest {
            entry: "/app/main.ts".to_string(),
        });
        let privileged = sim_prefix.len();
        let mut rules = sim_prefix;
        rules.push(inherit("fino:file"));
        rules.push(inherit("internal:io/file"));
        let merged = merge_child_rules(&parent, rules, privileged, true).unwrap();
        // Caller-requested public module is inherited from parent.
        assert!(matches!(
            resolve_directive(&merged, None, "fino:file"),
            Some(ImportDirective::Inherit)
        ));
        // SimGuest's internal:io/file remap survives caller's Inherit("internal:io/file").
        assert!(matches!(
            resolve_directive(&merged, Some("fino:file"), "internal:io/file"),
            Some(ImportDirective::Remap { target }) if target == "internal:guest/io/file"
        ));
        // TestWorker's virtual-stdio remap survives caller's Inherit("internal:io/stdio").
        let (_, worker_prefix, _, _) = recipe_parts(EntryRecipe::TestWorker);
        let worker_priv = worker_prefix.len();
        let mut worker_rules = worker_prefix;
        worker_rules.push(inherit(STDIO));
        let merged = merge_child_rules(&parent, worker_rules, worker_priv, false).unwrap();
        assert!(matches!(
            resolve_directive(&merged, Some("fino:process"), STDIO),
            Some(ImportDirective::Remap { target }) if target == VIRTUAL_STDIO
        ));
    }

    #[test]
    fn only_sim_family_sources_are_admitted_from_the_sim_caller() {
        let parent = vec![block("internal:*")];
        let allowed = "internal:io/terminal";
        assert!(merge_child_rules(&parent, vec![source(allowed)], 0, true).is_ok());
        assert!(merge_child_rules(&parent, vec![source(allowed)], 0, false).is_err());
        // Bootstrap-imported families must never be admitted as inline source.
        for bootstrap_family in [
            "internal:io/process",
            "internal:io/cwd",
            "internal:io/stream",
            "internal:io/spawn",
            "internal:io/security",
            "internal:io/socket",
            "internal:io/file",
        ] {
            assert!(
                merge_child_rules(&parent, vec![source(bootstrap_family)], 0, true).is_err(),
                "{bootstrap_family} must be refused"
            );
        }
        assert!(merge_child_rules(&parent, vec![source("internal:io/nope")], 0, true).is_err());
        assert!(
            merge_child_rules(
                &parent,
                vec![remap(allowed, "internal:test-worker")],
                0,
                true
            )
            .is_err()
        );
    }

    #[test]
    fn sim_recipe_is_built_from_registered_guest_families() {
        let (entry, rules, authority, _) = recipe_parts(EntryRecipe::SimGuest {
            entry: "/app/main.ts".to_string(),
        });
        assert_eq!(entry, "internal:sim/guest");
        assert_eq!(authority, EntryAuthority::SimGuest);
        assert!(rules.len() > 3);
        assert!(rules.iter().any(
            |rule| rule.pattern == ImportPattern::Exact(STDIO.to_string())
                && matches!(rule.directive, ImportDirective::Inherit)
        ));
        let (pool_entry, pool_rules, pool_authority, _) = recipe_parts(EntryRecipe::WasmPoolWorker);
        assert_eq!(pool_entry, "internal:wasm/pool-worker");
        assert!(pool_rules.is_empty());
        assert_eq!(pool_authority, EntryAuthority::Runtime);
        let (_, worker, _, _) = recipe_parts(EntryRecipe::TestWorker);
        assert!(matches!(
            resolve_directive(&worker, None, STDIO),
            Some(ImportDirective::Remap { target }) if target == VIRTUAL_STDIO
        ));
        assert!(rules.iter().any(|rule| matches!(
            &rule.directive,
            ImportDirective::Remap { target } if target == "internal:guest/io/file"
        )));
    }

    /// Small deterministic generator for the property tests.
    struct Lcg(u64);
    impl Lcg {
        fn next(&mut self, n: usize) -> usize {
            self.0 = self
                .0
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            ((self.0 >> 33) as usize) % n
        }
        fn text(&mut self) -> String {
            (0..self.next(3))
                .map(|_| ['a', 'b'][self.next(2)])
                .collect()
        }
        fn pattern(&mut self) -> ImportPattern {
            match self.next(4) {
                0 => ImportPattern::CatchAll,
                1 => ImportPattern::Prefix(self.text()),
                _ => ImportPattern::Exact(self.text()),
            }
        }
    }

    /// Every string over the pattern alphabet plus one foreign character, up
    /// to one longer than any generated pattern.
    fn universe() -> Vec<String> {
        let mut out = vec![String::new()];
        let mut frontier = vec![String::new()];
        for _ in 0..3 {
            let mut next = Vec::new();
            for s in &frontier {
                for c in ['a', 'b', 'z'] {
                    next.push(format!("{s}{c}"));
                }
            }
            out.extend(next.iter().cloned());
            frontier = next;
        }
        out
    }

    #[test]
    fn probing_finds_a_block_exactly_when_one_exists() {
        let universe = universe();
        let mut rng = Lcg(0x5eed);
        for _ in 0..4000 {
            let rules: Vec<ImportRule> = (0..1 + rng.next(5))
                .map(|_| {
                    let directive = if rng.next(2) == 0 {
                        ImportDirective::Block
                    } else {
                        ImportDirective::Inherit
                    };
                    rule(rng.pattern(), directive)
                })
                .collect();
            let pattern = rng.pattern();
            let brute = universe.iter().any(|s| {
                pattern.matches(s)
                    && matches!(
                        resolve_directive(&rules, None, s),
                        Some(ImportDirective::Block)
                    )
            });
            assert_eq!(
                first_blocked(&rules, &pattern).is_some(),
                brute,
                "rules {rules:?} pattern {pattern:?}"
            );
        }
    }

    #[test]
    fn unattributed_probing_covers_every_importer() {
        let universe = universe();
        let mut rng = Lcg(0xf00d);
        for _ in 0..4000 {
            let rules: Vec<ImportRule> = (0..1 + rng.next(5))
                .map(|_| {
                    let directive = if rng.next(2) == 0 {
                        ImportDirective::Block
                    } else {
                        ImportDirective::Inherit
                    };
                    let mut generated = rule(rng.pattern(), directive);
                    if rng.next(2) == 0 {
                        generated.from = Some(rng.pattern());
                    }
                    generated
                })
                .collect();
            let pattern = rng.pattern();
            let view = unattributed_rules(&rules);
            let found = first_blocked(&view, &pattern).is_some();
            // Exact on the unattributed view itself.
            let brute_view = universe.iter().any(|s| {
                pattern.matches(s)
                    && matches!(
                        resolve_directive(&view, None, s),
                        Some(ImportDirective::Block)
                    )
            });
            assert_eq!(found, brute_view, "rules {rules:?} pattern {pattern:?}");
            // Sound for the original rules under every importer.
            let blocked_for_someone = universe.iter().any(|s| {
                pattern.matches(s)
                    && universe.iter().any(|importer| {
                        matches!(
                            resolve_directive(&rules, Some(importer), s),
                            Some(ImportDirective::Block)
                        )
                    })
            });
            if blocked_for_someone {
                assert!(found, "rules {rules:?} pattern {pattern:?}");
            }
        }
    }

    #[test]
    fn creator_view_binds_by_the_creator() {
        let mut scoped = block("fino:ffi");
        scoped.from = Some(ImportPattern::parse("app:a"));
        let mut allow = inherit("fino:fs");
        allow.from = Some(ImportPattern::parse("app:a"));
        let rules = vec![scoped, allow];
        let a = creator_view(&rules, Some("app:a"));
        assert!(matches!(
            resolve_directive(&a, Some("realm:source/1.ts"), "fino:ffi"),
            Some(ImportDirective::Block)
        ));
        let b = creator_view(&rules, Some("app:b"));
        assert!(resolve_directive(&b, Some("realm:source/1.ts"), "fino:ffi").is_none());
        let unknown = creator_view(&rules, None);
        assert!(matches!(
            resolve_directive(&unknown, None, "fino:ffi"),
            Some(ImportDirective::Block)
        ));
        // Scoped allows stay scoped; only blocks are promoted.
        assert!(matches!(
            resolve_directive(&unknown, Some("app:a"), "fino:fs"),
            Some(ImportDirective::Inherit)
        ));
        assert!(resolve_directive(&unknown, Some("app:b"), "fino:fs").is_none());
    }

    #[test]
    fn file_url_patterns_are_stored_in_path_form() {
        assert_eq!(
            ImportPattern::parse("file:///x/my%20dir/*"),
            ImportPattern::Prefix("/x/my dir/".to_string())
        );
        assert_eq!(
            ImportPattern::parse("file://localhost/x/a.ts"),
            ImportPattern::Exact("/x/a.ts".to_string())
        );
        assert_eq!(
            ImportPattern::parse("file://*"),
            ImportPattern::Prefix("/".to_string())
        );
        assert!(ImportPattern::parse("/x/*").matches("file:///x/a.ts"));
        assert!(ImportPattern::parse("file:///x/*").matches("/x/a.ts"));
        assert!(!ImportPattern::parse("file:///x/*").matches("fino:x"));
    }

    #[test]
    fn file_url_prefixes_inside_the_root_spelling_cover_every_path() {
        for pattern in [
            "file://localhost*",
            "file://localhost/*",
            "file:///*",
            "file:*",
        ] {
            let pattern = ImportPattern::parse(pattern);
            assert!(pattern.matches("/x/a.ts"), "{pattern:?}");
            assert!(pattern.matches("file://localhost/x/a.ts"), "{pattern:?}");
        }
    }

    #[test]
    fn inherit_in_either_path_spelling_keeps_the_parent_block() {
        for (parent_pattern, child_pattern) in [
            ("file:///x/secret/*", "/x/secret/*"),
            ("/x/secret/*", "file:///x/secret/*"),
        ] {
            let parent = vec![block(parent_pattern)];
            let merged = merge_child_rules(&parent, vec![inherit(child_pattern)], 0, false)
                .expect("inherit merges cleanly");
            for target in ["/x/secret/a.ts", "file:///x/secret/a.ts"] {
                assert!(
                    matches!(
                        resolve_directive(&merged, None, target),
                        Some(ImportDirective::Block)
                    ),
                    "{child_pattern} under {parent_pattern} re-granted {target}"
                );
            }
        }
    }

    #[test]
    fn case_insensitive_matching_folds_both_sides() {
        let pattern = ImportPattern::parse("/x/Secret/*");
        assert!(pattern.matches_ignoring_case("/X/SECRET/a.ts"));
        assert!(!pattern.matches("/X/SECRET/a.ts"));
    }

    #[test]
    fn none_importer_never_matches_empty_from_pattern() {
        let empty_from = ImportRule {
            from: Some(ImportPattern::Exact(String::new())),
            pattern: ImportPattern::parse("fino:ffi"),
            directive: ImportDirective::Inherit,
        };
        assert!(!empty_from.matches_importer(None));
        assert!(empty_from.matches_importer(Some("")));
        assert!(
            resolve_directive(&[block("fino:ffi"), empty_from], None, "fino:ffi")
                .is_some_and(|d| matches!(d, ImportDirective::Block))
        );
    }

    #[test]
    fn denied_host_recipe_keeps_creator_authority_and_survives_inherit() {
        let (entry, prefix, authority, family_sources) = recipe_parts(EntryRecipe::DeniedHost {
            entry: "/app/agent.ts".to_string(),
        });
        assert_eq!(entry, "/app/agent.ts");
        assert_eq!(authority, EntryAuthority::Creator);
        assert!(!family_sources);
        let privileged = prefix.len();
        let mut child_rules = prefix;
        child_rules.push(block("*"));
        child_rules.push(inherit("internal:io/file"));
        child_rules.push(inherit("*"));
        let merged = merge_child_rules(&[], child_rules, privileged, false).unwrap();
        assert!(matches!(
            resolve_directive(&merged, None, "internal:io/file"),
            Some(ImportDirective::Remap { target }) if target == "internal:guest/io/file"
        ));
        assert!(matches!(
            resolve_directive(&merged, None, "internal:broadcast"),
            Some(ImportDirective::Remap { target }) if target == "internal:denied/broadcast"
        ));
        assert!(matches!(
            resolve_directive(&merged, None, "internal:realm-native"),
            Some(ImportDirective::Remap { target }) if target == "internal:denied/realm-native"
        ));
        assert!(matches!(
            resolve_directive(&merged, None, "internal:runtime/libc"),
            Some(ImportDirective::Remap { target }) if target == "internal:runtime/untrusted-libc"
        ));
        // Without virtual stdio, forwarded Stdio frames are ignored (0).
        assert_eq!(stdio_policy_for_rules(&merged), 0);
        // With virtual stdio alone, trusted children forward verbatim (1).
        let (_, worker_rules, _, _) = recipe_parts(EntryRecipe::TestWorker);
        assert_eq!(stdio_policy_for_rules(&worker_rules), 1);
        // With both virtual stdio and DeniedHost, parent sanitizes Stdio (2).
        let (_, denied_prefix, _, _) = recipe_parts(EntryRecipe::DeniedHost {
            entry: "/app/agent.ts".to_string(),
        });
        let mut denied_with_blocks = denied_prefix.clone();
        denied_with_blocks.push(block("*"));
        denied_with_blocks.push(block("internal:io/stdio"));
        denied_with_blocks.push(block("internal:runtime/libc"));
        let combined = merge_child_rules(
            &worker_rules,
            denied_with_blocks,
            denied_prefix.len(),
            false,
        )
        .unwrap();
        assert_eq!(stdio_policy_for_rules(&combined), 2);
    }
}
