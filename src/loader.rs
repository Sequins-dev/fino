//! V8 module loader — resolve callback, import.meta hook, dynamic import,
//! and the `internal:loader-hooks` synthetic module.

use std::path::{Component, Path, PathBuf};

use oxc_sourcemap::SourceMap;
use v8;

use crate::{
    async_context, async_runtime_module, ffi, inspector_module, platform, profiler, realm,
    state::ImportAuthority, state::ImportDirective, state::ImportPattern, state::ImportRule,
    state::get_state, typescript_format,
};

/// Builtins built to be exposed to a less privileged Realm. Only these may back
/// a Facade body or be the target of a child Realm's Remap past a parent block:
/// they confer no host authority beyond what the importing Realm already has.
pub const GUEST_BUILTIN_PREFIX: &str = "internal:guest/";

// ---------------------------------------------------------------------------
// Built-in module registry
// ---------------------------------------------------------------------------

enum BuiltinKind {
    Source {
        code: &'static str,
        /// Build-time base64 `data:` URL of the module's source map.
        source_map_url: &'static str,
        /// Virtual source path (without extension) used for relative-import
        /// resolution and import.meta.filename. Stored here so the separate
        /// `builtin_source_path` lookup can be derived from BUILTINS directly,
        /// eliminating the duplicate match expression.
        path: &'static str,
    },
    Synthetic(for<'s> fn(&mut v8::PinScope<'s, '_>) -> v8::Local<'s, v8::Module>),
}

type BuiltinEntry = (&'static str, BuiltinKind);

#[cfg(target_os = "macos")]
const LOOP_BACKEND_SRC: &str =
    include_str!(concat!(env!("OUT_DIR"), "/js/internal/runtime/kqueue.mjs"));
#[cfg(target_os = "macos")]
const LOOP_BACKEND_MAP_URL: &str = include_str!(concat!(
    env!("OUT_DIR"),
    "/js/internal/runtime/kqueue.mjs.mapurl"
));
#[cfg(not(target_os = "macos"))]
const LOOP_BACKEND_SRC: &str =
    include_str!(concat!(env!("OUT_DIR"), "/js/internal/runtime/linux.mjs"));
#[cfg(not(target_os = "macos"))]
const LOOP_BACKEND_MAP_URL: &str = include_str!(concat!(
    env!("OUT_DIR"),
    "/js/internal/runtime/linux.mjs.mapurl"
));

macro_rules! source_builtin {
    ($specifier:literal, $path:literal) => {
        (
            $specifier,
            BuiltinKind::Source {
                code: include_str!(concat!(env!("OUT_DIR"), "/js/", $path, ".mjs")),
                source_map_url: include_str!(concat!(
                    env!("OUT_DIR"),
                    "/js/",
                    $path,
                    ".mjs.mapurl"
                )),
                path: $path,
            },
        )
    };
}

static EXPLICIT_BUILTINS: &[BuiltinEntry] = &[
    // Synthetic Rust modules
    (
        "internal:broadcast",
        BuiltinKind::Synthetic(realm::broadcast::create_module),
    ),
    (
        "internal:ffi-native",
        BuiltinKind::Synthetic(ffi::create_module),
    ),
    (
        "internal:serializer",
        BuiltinKind::Synthetic(realm::serializer::create_module),
    ),
    (
        "internal:thread-port",
        BuiltinKind::Synthetic(realm::thread::create_thread_port_module),
    ),
    (
        "internal:transit-port",
        BuiltinKind::Synthetic(realm::transit::create_module),
    ),
    (
        "internal:realm-bridge",
        BuiltinKind::Synthetic(realm::create_realm_bridge_module),
    ),
    (
        "internal:realm-native",
        BuiltinKind::Synthetic(realm::create_realm_native_module),
    ),
    (
        "internal:realm-authority",
        BuiltinKind::Synthetic(realm::create_realm_authority_module),
    ),
    (
        "internal:synthetic-install",
        BuiltinKind::Synthetic(realm::synthetic::create_install_module),
    ),
    (
        "internal:process",
        BuiltinKind::Synthetic(platform::create_module),
    ),
    (
        "internal:async-context",
        BuiltinKind::Synthetic(async_context::create_module),
    ),
    (
        "internal:async-runtime",
        BuiltinKind::Synthetic(async_runtime_module::create_module),
    ),
    (
        "internal:inspector",
        BuiltinKind::Synthetic(inspector_module::create_module),
    ),
    (
        "internal:process-profiler",
        BuiltinKind::Synthetic(profiler::create_process_module),
    ),
    (
        "internal:format/typescript",
        BuiltinKind::Synthetic(typescript_format::create_module),
    ),
    (
        "internal:loader-hooks",
        BuiltinKind::Synthetic(loader_hooks_module),
    ),
    (
        "internal:scheduler-native",
        BuiltinKind::Synthetic(crate::scheduler_native::create_module),
    ),
    (
        "fino:profiler",
        BuiltinKind::Synthetic(profiler::create_module),
    ),
    // Platform-selected event-loop backend (kqueue on macOS, linux on Linux)
    (
        "internal:runtime/loop-backend",
        BuiltinKind::Source {
            code: LOOP_BACKEND_SRC,
            source_map_url: LOOP_BACKEND_MAP_URL,
            path: "internal/runtime/loop-backend",
        },
    ),
];

/// Source builtins derived from `js/` by `build.rs`, sorted by specifier.
static SOURCE_BUILTINS: &[BuiltinEntry] = include!(concat!(env!("OUT_DIR"), "/builtin_sources.rs"));

fn all_builtins() -> impl Iterator<Item = &'static BuiltinEntry> {
    EXPLICIT_BUILTINS.iter().chain(SOURCE_BUILTINS.iter())
}

fn find_builtin(spec: &str) -> Option<&'static BuiltinEntry> {
    if let Some(entry) = EXPLICIT_BUILTINS.iter().find(|(s, _)| *s == spec) {
        return Some(entry);
    }
    SOURCE_BUILTINS
        .binary_search_by_key(&spec, |(s, _)| *s)
        .ok()
        .map(|idx| &SOURCE_BUILTINS[idx])
}

/// Specifier → virtual source path lookup, derived from the BUILTINS table.
///
/// Previously maintained as a parallel `match` expression; now built once at
/// startup from the `path` field on `BuiltinKind::Source` entries. A handful
/// of specifiers registered outside the BUILTINS slice are handled explicitly.
fn builtin_source_path(spec: &str) -> Option<&'static str> {
    use std::sync::OnceLock;
    static MAP: OnceLock<std::collections::HashMap<&'static str, &'static str>> = OnceLock::new();
    let map = MAP.get_or_init(|| {
        let mut m = std::collections::HashMap::new();
        // Entries registered outside the BUILTINS slice (e.g. internal/main.mjs
        // compiled inline in runtime.rs and re-registered as "internal:main").
        m.insert("internal:main", "internal/main");
        for (specifier, kind) in all_builtins() {
            if let BuiltinKind::Source { path, .. } = kind {
                m.insert(specifier, path);
            }
        }
        m
    });
    map.get(spec).copied()
}

fn strip_builtin_extension(path: &str) -> &str {
    for ext in [".ts", ".mts", ".mjs", ".js", ".json"] {
        if let Some(stripped) = path.strip_suffix(ext) {
            return stripped;
        }
    }
    path
}

fn normalize_builtin_path(path: &Path) -> String {
    let mut parts: Vec<String> = Vec::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                parts.pop();
            }
            Component::Normal(part) => parts.push(part.to_string_lossy().into_owned()),
            Component::RootDir | Component::Prefix(_) => {}
        }
    }
    parts.join("/")
}

fn resolve_builtin_relative(referrer_spec: &str, specifier: &str) -> Option<&'static str> {
    if !specifier.starts_with("./") && !specifier.starts_with("../") {
        return None;
    }
    let referrer_path = builtin_source_path(referrer_spec)?;
    let mut base = PathBuf::from(referrer_path);
    base.pop();
    let resolved = normalize_builtin_path(&base.join(strip_builtin_extension(specifier)));

    all_builtins().find_map(|(candidate, _)| {
        if builtin_source_path(candidate) == Some(resolved.as_str()) {
            Some(*candidate)
        } else {
            None
        }
    })
}

fn source_specifier_path(specifier: &str) -> Option<PathBuf> {
    if specifier.starts_with("file://") {
        return file_url_to_path(specifier).ok();
    }
    if specifier.starts_with('/') {
        return Some(PathBuf::from(specifier));
    }
    None
}

fn builtin_source_override_root(scope: &mut v8::PinScope) -> Option<PathBuf> {
    let state_rc = get_state(scope);
    state_rc
        .borrow()
        .process_env
        .env_vars
        .get("FINO_BUILTIN_SOURCE_ROOT")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn builtin_source_override_enabled(scope: &mut v8::PinScope, spec: &str) -> bool {
    let state_rc = get_state(scope);
    let state = state_rc.borrow();
    let Some(filter) = state.process_env.env_vars.get("FINO_BUILTIN_SOURCE_FILTER") else {
        return true;
    };
    if filter.is_empty() {
        return true;
    }
    filter.split(',').map(str::trim).any(|pattern| {
        if pattern.is_empty() {
            false
        } else if let Some(prefix) = pattern.strip_suffix('*') {
            spec.starts_with(prefix)
        } else {
            spec == pattern || spec.starts_with(pattern)
        }
    })
}

fn load_builtin_source_override<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    spec: &str,
    path: &str,
) -> Option<v8::Local<'s, v8::Module>> {
    if !builtin_source_override_enabled(scope, spec) {
        return None;
    }
    let root = builtin_source_override_root(scope)?;
    let base = root.join(path);
    let mjs_path = base.with_extension("mjs");
    if let Ok(source) = std::fs::read_to_string(&mjs_path) {
        return compile_builtin_module(scope, &source, spec, None);
    }

    let mts_path = base.with_extension("mts");
    let source = std::fs::read_to_string(&mts_path).ok()?;
    let stripped = match typescript_format::strip_typescript_module(&mts_path, &source) {
        Ok(stripped) => stripped,
        Err(message) => {
            throw_loader_error(
                scope,
                &format!("TypeScript error in {}: {message}", mts_path.display()),
            );
            return None;
        }
    };
    let source_map_url = register_source_map_from_json(scope, spec, &stripped.map);
    compile_builtin_module(scope, &stripped.code, spec, source_map_url.as_deref())
}

// ---------------------------------------------------------------------------
// internal:loader-hooks synthetic module
// ---------------------------------------------------------------------------

/// Creates `internal:loader-hooks` — exposes `registerResolve` and
/// `registerInitMeta` so `internal:loader` can install JS callbacks for
/// filesystem resolution and `import.meta` population.
pub fn loader_hooks_module<'s>(scope: &mut v8::PinScope<'s, '_>) -> v8::Local<'s, v8::Module> {
    let export_names: Vec<v8::Local<v8::String>> = [
        "registerResolve",
        "registerInitMeta",
        "registerTranspile",
        "getPackageMap",
        "importDirective",
        "getSourceMap",
        "lookupOriginalPosition",
        "allowInternalForTests",
        "builtinSources",
        "builtinSourceMap",
        "builtinAssets",
        "builtinDigest",
    ]
    .iter()
    .map(|n| v8::String::new(scope, n).unwrap())
    .collect();
    let name = v8::String::new(scope, "internal:loader-hooks").unwrap();
    v8::Module::create_synthetic_module(scope, name, &export_names, loader_hooks_eval)
}

fn loader_hooks_eval<'a>(
    context: v8::Local<'a, v8::Context>,
    module: v8::Local<'a, v8::Module>,
) -> Option<v8::Local<'a, v8::Value>> {
    v8::callback_scope!(unsafe let scope, context);

    crate::set_fn!(scope, module, "registerResolve", register_resolve);
    crate::set_fn!(scope, module, "registerInitMeta", register_init_meta);
    crate::set_fn!(scope, module, "registerTranspile", register_transpile);
    crate::set_fn!(scope, module, "getPackageMap", get_package_map);
    crate::set_fn!(scope, module, "importDirective", import_directive);
    crate::set_fn!(scope, module, "getSourceMap", get_source_map);
    crate::set_fn!(scope, module, "builtinSources", builtin_sources);
    crate::set_fn!(scope, module, "builtinSourceMap", builtin_source_map);
    crate::set_fn!(scope, module, "builtinAssets", builtin_assets);
    crate::set_fn!(scope, module, "builtinDigest", builtin_digest);
    crate::set_fn!(
        scope,
        module,
        "lookupOriginalPosition",
        lookup_original_position
    );
    crate::set_fn!(
        scope,
        module,
        "allowInternalForTests",
        allow_internal_for_tests
    );

    Some(v8::undefined(scope).into())
}

fn register_resolve(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let func_val: v8::Local<v8::Value> = args.get(0);
    if let Ok(func) = v8::Local::<v8::Function>::try_from(func_val) {
        let global = v8::Global::new(scope, func);
        get_state(scope).borrow_mut().resolve_fn = Some(global);
    }
}

fn register_init_meta(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let func_val: v8::Local<v8::Value> = args.get(0);
    if let Ok(func) = v8::Local::<v8::Function>::try_from(func_val) {
        let global = v8::Global::new(scope, func);
        get_state(scope).borrow_mut().init_meta_fn = Some(global);
    }
}

fn register_transpile(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let func_val: v8::Local<v8::Value> = args.get(0);
    if let Ok(func) = v8::Local::<v8::Function>::try_from(func_val) {
        let global = v8::Global::new(scope, func);
        get_state(scope).borrow_mut().transpile_fn = Some(global);
    }
}

/// Report which import rule governs a module target, as a lowercase kind.
///
/// `importDirective(from, target, ignoreCase, subtree)` returns `"block"`,
/// `"inherit"`, `"remap"`, `"source"`, `"facade"`, `"installed"`, or `null`
/// when no rule matches (or `"block"`/`"open"` when `subtree` is true).
/// `internal:loader` queries it before probing the filesystem so a target the
/// Realm may not import is refused without touching the disk. `ignoreCase`
/// matches names on a case-insensitive volume. Every ancestor Realm's rule
/// prefix is evaluated as an outer conjunction (`parent allows AND child
/// allows`), so a child's `Inherit` rule cannot shadow a parent `Block` under
/// case-insensitive matching. It reports policy and grants nothing.
fn import_directive(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let from_val = args.get(0);
    let from = if from_val.is_null_or_undefined() {
        None
    } else {
        let Some(s) = from_val.to_string(scope) else {
            return;
        };
        Some(s.to_rust_string_lossy(scope))
    };
    let Some(target) = args
        .get(1)
        .to_string(scope)
        .map(|s| s.to_rust_string_lossy(scope))
    else {
        return;
    };
    let ignore_case = args.get(2).boolean_value(scope);
    let subtree = args.get(3).boolean_value(scope);
    let (kind, is_block) = {
        let state = get_state(scope);
        let mut st = state.borrow_mut();
        let (kind, is_block) = if let Some(ref mut active) = st.resolve_rules_override {
            if subtree {
                let blocked = subtree_blocked_with_layers(
                    &active.rules,
                    &active.layers,
                    from.as_deref(),
                    &target,
                    ignore_case,
                );
                if blocked {
                    active.hit_block = true;
                }
                (Some(if blocked { "block" } else { "open" }), blocked)
            } else {
                let kind = effective_directive(
                    &active.rules,
                    &active.layers,
                    from.as_deref(),
                    &[&target],
                    ignore_case,
                )
                .map(|directive| match directive {
                    ImportDirective::Block => "block",
                    ImportDirective::Inherit => "inherit",
                    ImportDirective::Remap { .. } => "remap",
                    ImportDirective::Source { .. } => "source",
                    ImportDirective::Facade(..) => "facade",
                    ImportDirective::Installed { .. } => "installed",
                });
                let blocked = kind == Some("block");
                if blocked {
                    active.hit_block = true;
                }
                (kind, blocked)
            }
        } else {
            let layers = st.entry_policy.effective_layers(st.import_rules.len());
            if subtree {
                let blocked = subtree_blocked_with_layers(
                    &st.import_rules,
                    &layers,
                    from.as_deref(),
                    &target,
                    ignore_case,
                );
                (Some(if blocked { "block" } else { "open" }), blocked)
            } else {
                let kind = effective_directive(
                    &st.import_rules,
                    &layers,
                    from.as_deref(),
                    &[&target],
                    ignore_case,
                )
                .map(|directive| match directive {
                    ImportDirective::Block => "block",
                    ImportDirective::Inherit => "inherit",
                    ImportDirective::Remap { .. } => "remap",
                    ImportDirective::Source { .. } => "source",
                    ImportDirective::Facade(..) => "facade",
                    ImportDirective::Installed { .. } => "installed",
                });
                (kind, kind == Some("block"))
            }
        };
        (kind, is_block)
    };
    let _ = is_block;
    match kind.and_then(|kind| v8::String::new(scope, kind)) {
        Some(kind) => rv.set(kind.into()),
        None => rv.set(v8::null(scope).into()),
    }
}

/// The directive of the last rule matching any of `targets` for `from`.
///
/// The targets name one module (for example its path and file URL), so they
/// are evaluated together: an allow for one spelling survives a deny-all
/// baseline, and a later deny of any spelling covers its aliases.
fn last_directive<'a>(
    rules: &'a [ImportRule],
    from: Option<&str>,
    targets: &[&str],
    ignore_case: bool,
) -> Option<&'a ImportDirective> {
    rules
        .iter()
        .rev()
        .find(|rule| {
            rule.matches_importer(from)
                && targets.iter().any(|target| {
                    if ignore_case {
                        rule.pattern.matches_ignoring_case(target)
                    } else {
                        rule.pattern.matches(target)
                    }
                })
        })
        .map(|rule| &rule.directive)
}

/// Whether `rules` block any of `targets` for `from`, ignoring catch-all
/// `Block("*")` rules. Mirrors `narrowing_check`'s exemption for child-defined
/// private `Source`/`Facade` names outside the builtin and file namespaces.
fn blocked_ignoring_catchall(
    rules: &[ImportRule],
    from: Option<&str>,
    targets: &[&str],
    ignore_case: bool,
) -> bool {
    rules
        .iter()
        .rev()
        .find(|rule| {
            !(matches!(rule.pattern, crate::state::ImportPattern::CatchAll)
                && matches!(rule.directive, ImportDirective::Block))
                && rule.matches_importer(from)
                && targets.iter().any(|target| {
                    if ignore_case {
                        rule.pattern.matches_ignoring_case(target)
                    } else {
                        rule.pattern.matches(target)
                    }
                })
        })
        .is_some_and(|rule| matches!(rule.directive, ImportDirective::Block))
}

/// Evaluate `rules` together with every ancestor layer in `layers` as an outer
/// conjunction (`parent allows AND child allows`).
///
/// If any ancestor layer blocks the target, the effective directive is
/// `Block` — preventing a child's `Inherit` rule (for example in another
/// letter case on a case-insensitive volume) from shadowing a parent `Block`.
/// The sole exception mirrors `narrowing_check`: a child's own `Source`,
/// `Facade`, or `Installed` rule for a private bare name outside builtin and
/// file namespaces is not blocked by an ancestor's catch-all `Block("*")`.
fn effective_directive<'a>(
    rules: &'a [ImportRule],
    layers: &[usize],
    from: Option<&str>,
    targets: &[&str],
    ignore_case: bool,
) -> Option<&'a ImportDirective> {
    let full = last_directive(rules, from, targets, ignore_case);
    if matches!(full, Some(ImportDirective::Block)) {
        return full;
    }
    let private_override = matches!(
        full,
        Some(
            ImportDirective::Source { .. }
                | ImportDirective::Facade(..)
                | ImportDirective::Installed { .. }
        )
    ) && targets
        .iter()
        .all(|target| !crate::realm::authority::names_builtin_or_file(target));
    for &split in layers {
        let split = split.min(rules.len());
        let slice = &rules[..split];
        if matches!(
            last_directive(slice, from, targets, ignore_case),
            Some(ImportDirective::Block)
        ) {
            if private_override && !blocked_ignoring_catchall(slice, from, targets, ignore_case) {
                continue;
            }
            return Some(&ImportDirective::Block);
        }
    }
    full
}

/// Whether every path under the directory `dir` (spelled with a trailing `/`)
/// is blocked in `rules` or in any ancestor layer in `layers`.
fn subtree_blocked_with_layers(
    rules: &[ImportRule],
    layers: &[usize],
    from: Option<&str>,
    dir: &str,
    ignore_case: bool,
) -> bool {
    if subtree_blocked(rules, from, dir, ignore_case) {
        return true;
    }
    layers.iter().any(|&split| {
        let split = split.min(rules.len());
        subtree_blocked(&rules[..split], from, dir, ignore_case)
    })
}

/// A string extending `prefix` by one character that none of `texts` uses at
/// that position, so it matches every prefix rule matching `prefix` and no
/// longer rule in `texts`. When `ignore_case` is true, also avoids any
/// character whose lowercased form is already in `used`.
fn fresh_extension(prefix: &str, texts: &[String], ignore_case: bool) -> String {
    let used: Vec<char> = texts
        .iter()
        .filter_map(|text| text.strip_prefix(prefix)?.chars().next())
        .collect();
    let next = (1u32..)
        .filter_map(char::from_u32)
        .find(|c| {
            !used.contains(c) && (!ignore_case || !c.to_lowercase().any(|lc| used.contains(&lc)))
        })
        .unwrap_or('\u{10FFFF}');
    format!("{prefix}{next}")
}

/// Whether every path strictly beneath the directory `dir` (spelled with a
/// trailing `/`) is blocked: a `Block` rule covers all of `dir` and every
/// equivalence class of paths beneath `dir` named by later non-`Block` rules
/// is still blocked by the full rule list. A walk may only pass through such a
/// directory's name when this is false.
fn subtree_blocked(rules: &[ImportRule], from: Option<&str>, dir: &str, ignore_case: bool) -> bool {
    let applies = |rule: &ImportRule| rule.matches_importer(from);
    let covers_subtree = |rule: &ImportRule| {
        if matches!(rule.pattern, crate::state::ImportPattern::Exact(_)) {
            return false;
        }
        if ignore_case {
            rule.pattern.matches_ignoring_case(dir)
        } else {
            rule.pattern.matches(dir)
        }
    };
    let Some(decider) = rules
        .iter()
        .rposition(|rule| applies(rule) && covers_subtree(rule))
    else {
        return false;
    };
    if !matches!(rules[decider].directive, ImportDirective::Block) {
        return false;
    }
    let dir = crate::state::fs_form(dir, false);
    let dir = if ignore_case {
        dir.to_lowercase()
    } else {
        dir.into_owned()
    };

    // Collect every applicable rule after `decider` whose pattern spells a
    // path beneath `dir`. Partitioning those patterns into finite probe points
    // (one per exact/prefix pattern plus a fresh extension of each prefix)
    // detects shadowed intermediate allows that a later Block re-closes.
    let mut tail_texts: Vec<String> = Vec::new();
    let mut has_allow = false;
    let mut candidate_patterns: Vec<(bool, String)> = Vec::new();
    for rule in &rules[decider + 1..] {
        if !applies(rule) {
            continue;
        }
        let (is_prefix, spelled) = match &rule.pattern {
            crate::state::ImportPattern::Exact(value) => {
                (false, crate::state::fs_form(value, false))
            }
            crate::state::ImportPattern::Prefix(value) => {
                (true, crate::state::fs_form(value, true))
            }
            crate::state::ImportPattern::CatchAll => continue,
        };
        let norm = if ignore_case {
            spelled.to_lowercase()
        } else {
            spelled.into_owned()
        };
        if !norm.starts_with(&dir) {
            continue;
        }
        if !is_prefix && norm.len() == dir.len() {
            // An exact rule on `dir` itself does not open any path beneath it.
            continue;
        }
        if !matches!(rule.directive, ImportDirective::Block) {
            has_allow = true;
        }
        tail_texts.push(norm.clone());
        candidate_patterns.push((is_prefix, norm));
    }
    if !has_allow {
        return true;
    }
    let mut points: Vec<String> = Vec::with_capacity(candidate_patterns.len() * 2);
    for (is_prefix, norm) in candidate_patterns {
        if is_prefix {
            if norm.len() > dir.len() {
                points.push(norm.clone());
            }
            points.push(fresh_extension(&norm, &tail_texts, ignore_case));
        } else {
            points.push(norm);
        }
    }
    !points.iter().any(|point| {
        !matches!(
            last_directive(rules, from, &[point.as_str()], ignore_case),
            Some(ImportDirective::Block)
        )
    })
}

fn get_package_map(
    scope: &mut v8::PinScope,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let state = get_state(scope);
    let json = state.borrow().package_map_json.clone();
    match json {
        Some(text) => {
            if let Some(value) = v8::String::new(scope, &text) {
                rv.set(value.into());
            } else {
                rv.set(v8::null(scope).into());
            }
        }
        None => rv.set(v8::null(scope).into()),
    }
}

/// Return the loader-cached source map JSON for a compiled resource.
///
/// Consumers own decoding and position lookup; the loader only exposes data it
/// already retains for stack-trace mapping.
fn get_source_map(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let resource = args
        .get(0)
        .to_string(scope)
        .map(|value| value.to_rust_string_lossy(scope));
    let json = resource.and_then(|resource| {
        get_state(scope)
            .borrow()
            .source_maps
            .get(&resource)
            .and_then(|cache| cache.map().map(|map| map.to_json_string()))
    });
    match json {
        Some(json) => match v8::String::new(scope, &json) {
            Some(value) => rv.set(value.into()),
            None => rv.set(v8::null(scope).into()),
        },
        None => rv.set(v8::null(scope).into()),
    }
}

include!(concat!(env!("OUT_DIR"), "/builtin_assets.rs"));

/// `[[specifier, path], ...]` for every source builtin compiled into this binary.
///
/// `path` is the virtual source path without extension; the original source is
/// in the `sourcesContent` of `builtinSourceMap(specifier)`.
fn builtin_sources(
    scope: &mut v8::PinScope,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let sources: Vec<(&str, &str)> = all_builtins()
        .filter_map(|(specifier, kind)| match kind {
            BuiltinKind::Source { path, .. } => Some((*specifier, *path)),
            BuiltinKind::Synthetic(_) => None,
        })
        .collect();
    rv.set(string_pairs(scope, &sources).into());
}

/// The embedded source map JSON of a source builtin, or `null`.
fn builtin_source_map(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let specifier = args.get(0).to_rust_string_lossy(scope);
    let json = find_builtin(&specifier)
        .and_then(|(_, kind)| match kind {
            BuiltinKind::Source { source_map_url, .. } => Some(*source_map_url),
            BuiltinKind::Synthetic(_) => None,
        })
        .and_then(crate::state::source_map_json_from_data_url);
    match json.and_then(|json| v8::String::new(scope, &json)) {
        Some(value) => rv.set(value.into()),
        None => rv.set(v8::null(scope).into()),
    }
}

/// `[[path, text], ...]` for the non-module files embedded for documentation.
fn builtin_assets(
    scope: &mut v8::PinScope,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    rv.set(string_pairs(scope, BUILTIN_ASSETS).into());
}

/// A digest of every embedded builtin source and asset, for keying derived caches.
fn builtin_digest(
    scope: &mut v8::PinScope,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let digest = v8::String::new(scope, BUILTIN_DIGEST).unwrap();
    rv.set(digest.into());
}

fn string_pairs<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    pairs: &[(&str, &str)],
) -> v8::Local<'s, v8::Array> {
    let mut out_elems: Vec<v8::Local<v8::Value>> = Vec::with_capacity(pairs.len());
    for (first, second) in pairs {
        let first: v8::Local<v8::Value> = v8::String::new(scope, first).unwrap().into();
        let second: v8::Local<v8::Value> = v8::String::new(scope, second).unwrap().into();
        let pair = v8::Array::new_with_elements(scope, &[first, second]);
        out_elems.push(pair.into());
    }
    v8::Array::new_with_elements(scope, &out_elems)
}

/// Grant user modules private builtins, for the test and bench runners only.
/// Refused unless this is the root Realm or a test worker started by the
/// test-worker recipe, so no other Realm can widen its own rules.
fn allow_internal_for_tests(
    scope: &mut v8::PinScope,
    _args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let state_rc = get_state(scope);
    let authority = state_rc.borrow().entry_policy.authority;
    if !matches!(
        authority,
        crate::state::EntryAuthority::Host | crate::state::EntryAuthority::TestWorker
    ) {
        crate::v8util::throw_error(
            scope,
            "allowInternalForTests: only the root Realm or a test worker may grant private builtins",
        );
        return;
    }
    state_rc.borrow_mut().import_rules.push(ImportRule {
        from: Some(ImportPattern::Prefix("file://".to_string())),
        pattern: ImportPattern::Prefix("internal:".to_string()),
        directive: ImportDirective::Inherit,
    });
}

fn lookup_original_position(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let resource = args
        .get(0)
        .to_string(scope)
        .map(|s| s.to_rust_string_lossy(scope));
    let line = args.get(1).uint32_value(scope);
    let column = args.get(2).uint32_value(scope);

    let (Some(resource), Some(line), Some(column)) = (resource, line, column) else {
        rv.set(v8::null(scope).into());
        return;
    };

    let mapped = {
        let state = get_state(scope);
        let state = state.borrow();
        state
            .source_maps
            .get(&resource)
            .and_then(|cache| cache.lookup(line.saturating_sub(1), column.saturating_sub(1)))
    };

    let Some((source, mapped_line, mapped_column)) = mapped else {
        rv.set(v8::null(scope).into());
        return;
    };

    let obj = v8::Object::new(scope);
    let source_key = v8::String::new(scope, "source").unwrap();
    let line_key = v8::String::new(scope, "line").unwrap();
    let column_key = v8::String::new(scope, "column").unwrap();
    let Some(source_value) = v8::String::new(scope, &source) else {
        rv.set(v8::null(scope).into());
        return;
    };
    let line_value = v8::Integer::new_from_unsigned(scope, mapped_line + 1);
    let column_value = v8::Integer::new_from_unsigned(scope, mapped_column + 1);
    obj.set(scope, source_key.into(), source_value.into());
    obj.set(scope, line_key.into(), line_value.into());
    obj.set(scope, column_key.into(), column_value.into());
    rv.set(obj.into());
}

// ---------------------------------------------------------------------------
// Module resolution callback
// ---------------------------------------------------------------------------

pub fn resolve_module_callback<'s>(
    context: v8::Local<'s, v8::Context>,
    specifier: v8::Local<'s, v8::String>,
    _import_attrs: v8::Local<'s, v8::FixedArray>,
    referrer: v8::Local<'s, v8::Module>,
) -> Option<v8::Local<'s, v8::Module>> {
    v8::callback_scope!(unsafe let scope, context);
    let raw_spec = specifier.to_rust_string_lossy(scope);

    // Resolve builtin-relative specifiers (e.g. './loop.ts' from a builtin).
    let state_rc = get_state(scope);
    let builtin_referrer: Option<String> = referrer
        .script_id()
        .and_then(|id| state_rc.borrow().builtin_specifiers.get(&id).cloned());
    let authority = module_authority(scope, referrer);
    let spec = if let Some(ref referrer_spec) = builtin_referrer {
        if let Some(builtin_spec) = resolve_builtin_relative(referrer_spec, &raw_spec) {
            builtin_spec.to_string()
        } else if raw_spec.starts_with("./") || raw_spec.starts_with("../") {
            let msg = v8::String::new(
                scope,
                &format!(
                    "Relative builtin import '{raw_spec}' from '{referrer_spec}' did not match another builtin; use file:// to load disk files"
                ),
            )?;
            let exc = v8::Exception::error(scope, msg);
            scope.throw_exception(exc);
            return None;
        } else {
            raw_spec
        }
    } else {
        raw_spec
    };

    let from_spec = builtin_referrer.clone().or_else(|| {
        referrer
            .script_id()
            .and_then(|id| state_rc.borrow().module_paths.get(&id).cloned())
            .map(|p| file_url_from_path(&p))
    });

    if spec.starts_with("fino:") || spec.starts_with("internal:") {
        return get_or_load_builtin(scope, &spec, from_spec.as_deref(), authority);
    }

    // For non-builtin specifiers, check if an import directive (e.g. Remap)
    // routes this spec through the builtin resolver.
    let has_directive = {
        let st = state_rc.borrow();
        let d = if authority.bypasses_block(&spec) {
            crate::state::resolve_directive_ignoring_blocks(
                &st.import_rules,
                from_spec.as_deref(),
                &spec,
            )
        } else {
            let layers = st.entry_policy.effective_layers(st.import_rules.len());
            effective_directive(
                &st.import_rules,
                &layers,
                from_spec.as_deref(),
                &[&spec],
                false,
            )
        };
        matches!(
            d,
            Some(ImportDirective::Block)
                | Some(ImportDirective::Remap { .. })
                | Some(ImportDirective::Source { .. })
                | Some(ImportDirective::Facade(..))
                | Some(ImportDirective::Installed { .. })
        )
    };
    if has_directive {
        return get_or_load_builtin(scope, &spec, from_spec.as_deref(), authority);
    }

    let referrer_dir = referrer
        .script_id()
        .and_then(|id| state_rc.borrow().module_paths.get(&id).cloned())
        .and_then(|p| p.parent().map(|p| p.to_path_buf()));
    let path = resolve_fs_specifier(scope, &spec, referrer_dir.as_deref(), from_spec.as_deref())?;
    get_or_load_fs_module(scope, &path)
}

// ---------------------------------------------------------------------------
// import.meta callback (registered on the isolate)
// ---------------------------------------------------------------------------

pub unsafe extern "C" fn init_import_meta_callback(
    context: v8::Local<v8::Context>,
    module: v8::Local<v8::Module>,
    meta: v8::Local<v8::Object>,
) {
    v8::callback_scope!(unsafe let scope, context);
    let state_rc = get_state(scope);

    let (path, specifier) = {
        let st = state_rc.borrow();
        let id = module.script_id();
        (
            id.and_then(|id| st.module_paths.get(&id).cloned()),
            id.and_then(|id| st.builtin_specifiers.get(&id).cloned()),
        )
    };
    if let Some(specifier) = specifier {
        if let (Some(key), Some(value)) = (
            v8::String::new(scope, "url"),
            v8::String::new(scope, &specifier),
        ) {
            meta.set(scope, key.into(), value.into());
        }
        return;
    }
    let Some(path) = path else { return };

    // Delegate to JS callback if registered.
    let init_meta_fn = state_rc
        .borrow()
        .init_meta_fn
        .as_ref()
        .map(|f| v8::Local::new(scope, f));

    if let Some(func) = init_meta_fn {
        let root = state_rc.borrow().process_env.root.clone();
        let Some(filename_val) = v8::String::new(scope, &path.to_string_lossy())
            .map(|s| -> v8::Local<v8::Value> { s.into() })
        else {
            return;
        };
        let Some(root_val) = v8::String::new(scope, &root.to_string_lossy())
            .map(|s| -> v8::Local<v8::Value> { s.into() })
        else {
            return;
        };
        let this = v8::undefined(scope).into();
        let _ = func.call(scope, this, &[meta.into(), filename_val, root_val]);
        return;
    }

    // Rust fallback (before internal:loader registers its callback).
    let filename = path.to_string_lossy();
    let url = file_url_from_path(&path);

    if let Some(url_str) = v8::String::new(scope, &url) {
        let key = v8::String::new(scope, "url").unwrap();
        meta.set(scope, key.into(), url_str.into());
    }
    if let Some(fname_str) = v8::String::new(scope, filename.as_ref()) {
        let key = v8::String::new(scope, "filename").unwrap();
        meta.set(scope, key.into(), fname_str.into());
    }
    if let Some(dir) = path.parent() {
        let dirname = dir.to_string_lossy();
        if let Some(dir_str) = v8::String::new(scope, dirname.as_ref()) {
            let key = v8::String::new(scope, "dirname").unwrap();
            meta.set(scope, key.into(), dir_str.into());
        }
    }

    // No `import.meta.resolve` here: only the rule-checking resolver in
    // `internal:loader` may resolve, so a module evaluated without it fails
    // closed instead of probing the host filesystem unchecked.
}

// ---------------------------------------------------------------------------
// Dynamic import callback
// ---------------------------------------------------------------------------

pub fn dynamic_import_callback<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    host_defined_options: v8::Local<'s, v8::Data>,
    resource_name: v8::Local<'s, v8::Value>,
    specifier: v8::Local<'s, v8::String>,
    _import_attrs: v8::Local<'s, v8::FixedArray>,
) -> Option<v8::Local<'s, v8::Promise>> {
    let resolver = v8::PromiseResolver::new(scope)?;
    let promise = resolver.get_promise(scope);
    let raw_spec = specifier.to_rust_string_lossy(scope);
    let referrer_url = referrer_from_hdo(scope, host_defined_options, resource_name);
    let authority = authority_from_hdo(scope, host_defined_options);
    // Source entrypoints may carry an absolute path rather than a file URL.
    // Use the same importer identity as static module resolution.
    let referrer_url = source_specifier_path(&referrer_url)
        .map(|path| file_url_from_path(&path))
        .unwrap_or(referrer_url);
    let referrer_is_user_code = referrer_url.starts_with("file://");

    // Resolve builtin-relative specifiers (e.g. './loop.ts' from a builtin).
    let builtin_spec = if referrer_is_user_code {
        None
    } else {
        resolve_builtin_relative(&referrer_url, &raw_spec)
    };
    let spec = if let Some(spec) = builtin_spec {
        spec.to_string()
    } else if !referrer_is_user_code && (raw_spec.starts_with("./") || raw_spec.starts_with("../"))
    {
        let msg = v8::String::new(
            scope,
            &format!(
                "Relative builtin import '{raw_spec}' from '{referrer_url}' did not match another builtin; use file:// to load disk files"
            ),
        )?;
        let exc = v8::Exception::error(scope, msg);
        resolver.reject(scope, exc);
        return Some(promise);
    } else {
        raw_spec
    };

    // Derive the referrer's directory for relative-path resolution.
    let referrer_dir: Option<PathBuf> = if referrer_is_user_code {
        file_url_to_path(&referrer_url)
            .ok()
            .and_then(|p| p.parent().map(|parent| parent.to_path_buf()))
    } else {
        None
    };

    // The bootstrap importing its Realm's entry uses the creator's authority,
    // never its own, and never the child's rules alone.
    if is_realm_entry_import(scope, &referrer_url, &spec, authority) {
        v8::tc_scope!(tc, scope);
        let module = load_realm_entry(tc, &spec, &referrer_url);
        settle_dynamic_import(tc, module, resolver);
        return Some(promise);
    }

    // In REPL mode there is no entry module; clear `bootstrapping` once
    // `internal:bootstrap` hands off to `internal:repl-handler`.
    if authority == ImportAuthority::Builtin
        && matches!(
            referrer_url.as_str(),
            "internal/bootstrap.mjs" | "internal:bootstrap"
        )
        && spec == "internal:repl-handler"
    {
        let state_rc = get_state(scope);
        let mut st = state_rc.borrow_mut();
        if st.repl_mode {
            st.bootstrapping = false;
        }
    }

    // Pre-check for blocked builtins WITHOUT creating a TryCatch.
    // Using scope.throw_exception() inside a TryCatch and then calling
    // tc.reset() can leave the isolate in an unexpected state when called
    // from within module evaluation (e.g. during TLA). By checking the
    // directive here and rejecting via a plain error value, we avoid the
    // exception/TryCatch machinery entirely for blocked imports.
    if spec.starts_with("fino:") || spec.starts_with("internal:") {
        let state_rc = crate::state::get_state(scope);
        let is_blocked = {
            let st = state_rc.borrow();
            // Builtin dynamic imports of public modules stay subject to the
            // Realm's rules because their specifiers are often caller-supplied.
            if spec.starts_with("internal:") && authority.bypasses_block(&spec) {
                false
            } else {
                let dir =
                    crate::state::resolve_directive(&st.import_rules, Some(&referrer_url), &spec);
                matches!(dir, Some(crate::state::ImportDirective::Block))
            }
        };
        if is_blocked {
            let msg_str = format!("Import of '{}' is blocked in this Realm", spec);
            if let Some(msg) = v8::String::new(scope, &msg_str) {
                let exc = v8::Exception::error(scope, msg);
                resolver.reject(scope, exc);
            }
            return Some(promise);
        }
    }

    v8::tc_scope!(tc, scope);

    let module = load_specifier(tc, &spec, &referrer_url, referrer_dir.as_deref(), authority);

    settle_dynamic_import(tc, module, resolver);
    Some(promise)
}

/// Called when a TLA module's evaluation Promise fulfills (all top-level awaits done).
/// Resolves the dynamic-import Promise with the module namespace.
fn tla_fulfill_callback(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let id = args.data().integer_value(scope).unwrap_or(-1) as u32;
    let state_rc = get_state(scope);
    let entry = {
        let mut st = state_rc.borrow_mut();
        let entry = st.tla_resolvers.get_mut(id as usize).and_then(|e| e.take());
        // Trim trailing None slots to prevent unbounded Vec growth.
        while st.tla_resolvers.last().map_or(false, |e| e.is_none()) {
            st.tla_resolvers.pop();
        }
        entry
    };
    if let Some((resolver_global, namespace_global)) = entry {
        let resolver = v8::Local::new(scope, &resolver_global);
        let namespace = v8::Local::new(scope, &namespace_global);
        resolver.resolve(scope, namespace);
    }
}

/// Called when a TLA module's evaluation Promise rejects.
/// Rejects the dynamic-import Promise with the rejection reason.
fn tla_reject_callback(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let id = args.data().integer_value(scope).unwrap_or(-1) as u32;
    let state_rc = get_state(scope);
    let entry = {
        let mut st = state_rc.borrow_mut();
        let entry = st.tla_resolvers.get_mut(id as usize).and_then(|e| e.take());
        while st.tla_resolvers.last().map_or(false, |e| e.is_none()) {
            st.tla_resolvers.pop();
        }
        entry
    };
    if let Some((resolver_global, _namespace_global)) = entry {
        let resolver = v8::Local::new(scope, &resolver_global);
        let reason = args.get(0);
        resolver.reject(scope, reason);
    }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/// Extract the referrer URL from `host_defined_options[0]`.
///
/// `compile_source_module` stores the resource name there as a canonical
/// embedder-controlled identifier. Falls back to `resource_name` for any code
/// compiled outside our loader (e.g. eval, snapshots).
///
/// # Safety
/// V8 always provides a valid `PrimitiveArray` for `host_defined_options` —
/// either the one we set or an empty default — so the unchecked cast is safe
/// and the length check guards the `get()` call.
fn referrer_from_hdo(
    scope: &mut v8::PinScope,
    hdo: v8::Local<v8::Data>,
    resource_name: v8::Local<v8::Value>,
) -> String {
    let arr = unsafe { v8::Local::<v8::PrimitiveArray>::cast_unchecked(hdo) };
    if arr.length() > 0 {
        arr.get(scope, 0)
            .to_string(scope)
            .map(|s| s.to_rust_string_lossy(scope))
            .unwrap_or_default()
    } else {
        resource_name
            .to_string(scope)
            .map(|s| s.to_rust_string_lossy(scope))
            .unwrap_or_default()
    }
}

/// Read the import authority `compile_module_with_authority` stored in a
/// module's host-defined options. Anything else carries no authority.
///
/// # Safety
/// As for [`referrer_from_hdo`]: V8 always passes a `PrimitiveArray` here,
/// and the length check guards the `get()` call. The slot is set only by
/// `compile_module_record`; scripts compiled elsewhere have shorter arrays.
fn authority_from_hdo(scope: &mut v8::PinScope, hdo: v8::Local<v8::Data>) -> ImportAuthority {
    let arr = unsafe { v8::Local::<v8::PrimitiveArray>::cast_unchecked(hdo) };
    if arr.length() < 2 {
        return ImportAuthority::User;
    }
    let value = arr.get(scope, 1);
    if !value.is_int32() {
        return ImportAuthority::User;
    }
    ImportAuthority::from_code(value.integer_value(scope).unwrap_or(0))
}

/// Import authority recorded for a compiled module; unrecorded modules are user code.
fn module_authority(scope: &mut v8::PinScope, module: v8::Local<v8::Module>) -> ImportAuthority {
    module
        .script_id()
        .and_then(|id| get_state(scope).borrow().module_authority.get(&id).copied())
        .unwrap_or(ImportAuthority::User)
}

/// Whether this is the child bootstrap importing its Realm's entry module.
fn is_realm_entry_import(
    scope: &mut v8::PinScope,
    from: &str,
    spec: &str,
    authority: ImportAuthority,
) -> bool {
    authority == ImportAuthority::Builtin
        && matches!(from, "internal/bootstrap.mjs" | "internal:bootstrap")
        && get_state(scope).borrow().entry_path.as_deref() == Some(spec)
}

/// Identity a module presents as an importer: its builtin or rule-defined
/// specifier, or the file URL it was loaded from.
pub(crate) fn module_identity(st: &crate::state::FinoState, script_id: i32) -> Option<String> {
    st.builtin_specifiers.get(&script_id).cloned().or_else(|| {
        st.module_paths
            .get(&script_id)
            .map(|p| file_url_from_path(p))
    })
}

/// The I/O families with a registered fail-closed `internal:guest/io/*` builtin.
pub(crate) fn guest_io_families() -> Vec<&'static str> {
    all_builtins()
        .filter_map(|(spec, _)| spec.strip_prefix("internal:guest/io/"))
        .collect()
}

/// Throw `message` as an Error and return `None`.
fn throw_none<'s, T>(scope: &mut v8::PinScope<'s, '_>, message: &str) -> Option<T> {
    if let Some(message) = v8::String::new(scope, message) {
        let exception = v8::Exception::error(scope, message);
        scope.throw_exception(exception);
    }
    None
}

/// Load a Realm's entry module with its creator's authority.
///
/// A recipe-authorized runtime entry is loaded straight from the builtin
/// registry, so no rule can redirect it; the host's own Realms load theirs as
/// the bootstrap's import. Otherwise the entry is resolved the way its creator would resolve it: the
/// child's rules may define or redirect the name, but anything they leave to
/// the creator's Realm — a builtin, a file, or a parent rule — must be one the
/// creator's rules (`import_rules[..inherited_rules]`) admit, evaluated for
/// the creating module. Private builtins are never an unprivileged entry.
fn load_realm_entry<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    entry: &str,
    from: &str,
) -> Option<v8::Local<'s, v8::Module>> {
    use crate::state::resolve_directive;
    const MAX_REMAP_DEPTH: usize = 64;

    let state_rc = get_state(scope);
    let (rules, policy) = {
        let mut st = state_rc.borrow_mut();
        // `internal:bootstrap` has finished installing globals, deterministic
        // effects, and sandbox policy. Clear `bootstrapping` here for every
        // Realm except `SimGuest`, which keeps it armed until
        // `internal:sim/guest` installs hermetic globals and hands off to
        // `importAsUser`.
        if st.entry_policy.authority != crate::state::EntryAuthority::SimGuest {
            st.bootstrapping = false;
        }
        (st.import_rules.clone(), st.entry_policy.clone())
    };
    match policy.authority {
        crate::state::EntryAuthority::TestWorker
        | crate::state::EntryAuthority::SimGuest
        | crate::state::EntryAuthority::Runtime => {
            return load_registered_builtin(scope, entry, Some(from));
        }
        crate::state::EntryAuthority::Host => {
            return load_specifier(scope, entry, from, None, ImportAuthority::Builtin);
        }
        crate::state::EntryAuthority::Creator => {}
    }
    let importer = policy.importer.as_deref();
    let split = policy.inherited_rules.min(rules.len());
    let ancestor_layers: Vec<usize> = policy
        .effective_layers(rules.len())
        .into_iter()
        .filter(|&n| n < split)
        .collect();
    // A creator with no module identity (eval, `new Function`) must not slip
    // between importer-scoped rules: every scoped block binds it, and no
    // scoped allow does.
    let (parent, parent_layers, child) = if importer.is_none() {
        let (parent, parent_layers) =
            crate::state::unattributed_rules_with_layers(&rules[..split], &ancestor_layers);
        (
            parent,
            parent_layers,
            crate::state::unattributed_rules(&rules[split..]),
        )
    } else {
        (
            rules[..split].to_vec(),
            ancestor_layers,
            rules[split..].to_vec(),
        )
    };
    let mut spec = entry.to_string();
    for _ in 0..MAX_REMAP_DEPTH {
        // Names the child's own rules define are authored by the creator.
        match resolve_directive(&child, importer, &spec).cloned() {
            Some(ImportDirective::Remap { target }) => {
                spec = target;
                continue;
            }
            Some(
                directive @ (ImportDirective::Source { .. }
                | ImportDirective::Facade(..)
                | ImportDirective::Installed { .. }),
            ) => {
                return load_with_directive(
                    scope,
                    &spec,
                    importer,
                    ImportAuthority::User,
                    Some(directive),
                    &mut std::collections::HashSet::new(),
                );
            }
            _ => {}
        }
        // Everything else is the creator's own import.
        match effective_directive(&parent, &parent_layers, importer, &[&spec], false).cloned() {
            Some(ImportDirective::Block) => {
                return throw_none(
                    scope,
                    &format!("Realm entry '{entry}' is blocked for the Realm's creator"),
                );
            }
            Some(ImportDirective::Remap { target }) => {
                spec = target;
                continue;
            }
            Some(
                directive @ (ImportDirective::Source { .. }
                | ImportDirective::Facade(..)
                | ImportDirective::Installed { .. }),
            ) => {
                return load_with_directive(
                    scope,
                    &spec,
                    importer,
                    ImportAuthority::User,
                    Some(directive),
                    &mut std::collections::HashSet::new(),
                );
            }
            _ => {}
        }
        if spec.starts_with("internal:") {
            return throw_none(
                scope,
                &format!(
                    "Realm entry '{entry}' resolves to private builtin '{spec}'; only runtime builtins may start from it"
                ),
            );
        }
        if spec.starts_with("fino:") {
            return load_registered_builtin(scope, &spec, Some(from));
        }
        // Resolve against the creator's rule view (not the child's possibly
        // deny-all rules) so a deny-all child can load an allowed entry while
        // blocked entries still fail before probing the host filesystem.
        let resolved = {
            v8::tc_scope!(tc, scope);
            let (path, hit_block) = resolve_fs_path_with_rules(
                tc,
                &spec,
                None,
                importer,
                Some((parent.clone(), parent_layers.clone())),
            );
            if let Some(path) = path {
                Ok(path)
            } else if hit_block {
                Err(true)
            } else {
                tc.rethrow();
                Err(false)
            }
        };
        let path = match resolved {
            Ok(path) => path,
            Err(true) => {
                return throw_none(
                    scope,
                    &format!("Realm entry '{entry}' is blocked for the Realm's creator"),
                );
            }
            Err(false) => return None,
        };
        let lexical_candidates = {
            let st = state_rc.borrow();
            lexical_fs_candidates(
                &spec,
                None,
                &st.process_env.root,
                st.package_map_json.is_some(),
                &path,
            )
        };
        let Some(path) =
            checked_fs_path(&parent, &parent_layers, importer, path, &lexical_candidates)
        else {
            return throw_none(
                scope,
                &format!("Realm entry '{entry}' is blocked for the Realm's creator"),
            );
        };
        return get_or_load_fs_module(scope, &path);
    }
    throw_none(
        scope,
        &format!("Realm entry '{entry}' exceeds the maximum remap depth ({MAX_REMAP_DEPTH})"),
    )
}

/// Load `spec` as an import from `from` with `authority`, the common path for
/// dynamic imports.
fn load_specifier<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    spec: &str,
    from: &str,
    referrer_dir: Option<&Path>,
    authority: ImportAuthority,
) -> Option<v8::Local<'s, v8::Module>> {
    if spec.starts_with("fino:") || spec.starts_with("internal:") {
        return get_or_load_builtin(scope, spec, Some(from), authority);
    }
    // A non-builtin specifier may still be routed by an import directive.
    let has_directive = {
        let state_rc = get_state(scope);
        let st = state_rc.borrow();
        let d = if authority.bypasses_block(spec) {
            crate::state::resolve_directive_ignoring_blocks(&st.import_rules, Some(from), spec)
        } else {
            let layers = st.entry_policy.effective_layers(st.import_rules.len());
            effective_directive(&st.import_rules, &layers, Some(from), &[spec], false)
        };
        matches!(
            d,
            Some(
                ImportDirective::Block
                    | ImportDirective::Remap { .. }
                    | ImportDirective::Source { .. }
                    | ImportDirective::Facade(..)
                    | ImportDirective::Installed { .. }
            )
        )
    };
    if has_directive {
        return get_or_load_builtin(scope, spec, Some(from), authority);
    }
    let path = resolve_fs_specifier(scope, spec, referrer_dir, Some(from))?;
    get_or_load_fs_module(scope, &path)
}

/// Import a caller-named `spec` with user authority and no referrer, settling
/// a new promise. With no importer to attribute it to, every importer-scoped
/// block in this Realm binds the import, along every remap it follows.
pub(crate) fn import_unattributed_user<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    spec: &str,
) -> Option<v8::Local<'s, v8::Promise>> {
    let resolver = v8::PromiseResolver::new(scope)?;
    let promise = resolver.get_promise(scope);
    v8::tc_scope!(tc, scope);
    let module = load_unattributed_user(tc, spec);
    settle_dynamic_import(tc, module, resolver);
    Some(promise)
}

fn load_unattributed_user<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    spec: &str,
) -> Option<v8::Local<'s, v8::Module>> {
    const MAX_REMAP_DEPTH: usize = 64;
    // SimGuest keeps `bootstrapping = true` until `internal:sim/guest` hands
    // off to the caller's entry here, so no user-authored Source can run
    // during bootstrap or before hermetic globals are installed.
    let (view, view_layers) = {
        let state_rc = get_state(scope);
        let mut st = state_rc.borrow_mut();
        if st.entry_policy.authority == crate::state::EntryAuthority::SimGuest {
            st.bootstrapping = false;
        }
        let layers = st.entry_policy.effective_layers(st.import_rules.len());
        crate::state::unattributed_rules_with_layers(&st.import_rules, &layers)
    };
    let mut name = spec.to_string();
    let mut visited = std::collections::HashSet::new();
    for depth in 0.. {
        match effective_directive(&view, &view_layers, None, &[&name], false).cloned() {
            Some(ImportDirective::Block) => {
                return throw_none(
                    scope,
                    &format!("Import of '{spec}' is blocked in this Realm"),
                );
            }
            Some(ImportDirective::Remap { target }) if depth < MAX_REMAP_DEPTH => {
                if !visited.insert(name) {
                    return throw_none(
                        scope,
                        &format!("Import of '{spec}' has a circular Remap rule"),
                    );
                }
                name = target;
            }
            Some(ImportDirective::Remap { .. }) => {
                return throw_none(
                    scope,
                    &format!("Import of '{spec}' exceeds the maximum remap depth"),
                );
            }
            Some(
                directive @ (ImportDirective::Source { .. }
                | ImportDirective::Facade(..)
                | ImportDirective::Installed { .. }),
            ) => {
                return load_with_directive(
                    scope,
                    &name,
                    None,
                    ImportAuthority::User,
                    Some(directive),
                    &mut visited,
                );
            }
            None | Some(ImportDirective::Inherit)
                if name.starts_with("fino:") || name.starts_with("internal:") =>
            {
                return load_with_directive(
                    scope,
                    &name,
                    None,
                    ImportAuthority::User,
                    None,
                    &mut visited,
                );
            }
            None | Some(ImportDirective::Inherit) => {
                let resolved = {
                    v8::tc_scope!(tc, scope);
                    let (path, hit_block) = resolve_fs_path_with_rules(
                        tc,
                        &name,
                        None,
                        None,
                        Some((view.clone(), view_layers.clone())),
                    );
                    if let Some(path) = path {
                        Ok(path)
                    } else if hit_block {
                        Err(true)
                    } else {
                        tc.rethrow();
                        Err(false)
                    }
                };
                let path = match resolved {
                    Ok(path) => path,
                    Err(true) => {
                        return throw_none(
                            scope,
                            &format!("Import of '{spec}' is blocked in this Realm"),
                        );
                    }
                    Err(false) => return None,
                };
                let lexical_candidates = {
                    let state_rc = get_state(scope);
                    let st = state_rc.borrow();
                    lexical_fs_candidates(
                        &name,
                        None,
                        &st.process_env.root,
                        st.package_map_json.is_some(),
                        &path,
                    )
                };
                let Some(path) =
                    checked_fs_path(&view, &view_layers, None, path, &lexical_candidates)
                else {
                    return throw_none(
                        scope,
                        &format!("Import of '{spec}' is blocked in this Realm"),
                    );
                };
                return get_or_load_fs_module(scope, &path);
            }
        }
    }
    unreachable!()
}

/// Interpret one `pathconf(_PC_CASE_SENSITIVE)` return value and errno:
/// - `>= 0`: `Some(res != 1)` so only an explicit `1` disables case folding;
/// - `< 0` with `ENOENT` or `ENOTDIR`: `None` (caller should walk up to parent);
/// - `< 0` with any other error (`EACCES`, `EPERM`, `EINVAL`, `ENOTSUP`, ...):
///   `Some(true)` (fail safe: treat as case-insensitive rather than adopting a
///   parent mount's case sensitivity).
#[cfg(any(target_os = "macos", test))]
fn pathconf_result_folds_case(res: libc::c_long, errno: Option<i32>) -> Option<bool> {
    if res >= 0 {
        return Some(res != 1);
    }
    if matches!(errno, Some(libc::ENOENT | libc::ENOTDIR)) {
        return None;
    }
    Some(true)
}

/// Whether the volume holding `path` (or its nearest existing ancestor)
/// compares names case-insensitively.
#[cfg(target_os = "macos")]
fn path_folds_case(path: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let mut probe = path;
    loop {
        let Ok(c_path) = std::ffi::CString::new(probe.as_os_str().as_bytes()) else {
            return true;
        };
        // Per POSIX/macOS pathconf(2), an indeterminate -1 does not modify
        // errno, so clear thread-local errno before each call to avoid
        // re-reading a stale ENOENT from an earlier iteration or canonicalize.
        unsafe {
            *libc::__error() = 0;
        }
        let res = unsafe { libc::pathconf(c_path.as_ptr(), libc::_PC_CASE_SENSITIVE) };
        let errno = if res < 0 {
            let err = unsafe { *libc::__error() };
            (err != 0).then_some(err)
        } else {
            None
        };
        if let Some(folds) = pathconf_result_folds_case(res, errno) {
            return folds;
        }
        match probe.parent() {
            Some(parent) if parent != probe => probe = parent,
            _ => return true,
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn path_folds_case(_path: &Path) -> bool {
    false
}

/// Collapse `.`, `..`, and repeated `/` in an absolute path without touching
/// the filesystem.
fn normalize_lexical_path(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => out.push(prefix.as_os_str()),
            Component::RootDir => out.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(segment) => out.push(segment),
        }
    }
    if out.as_os_str().is_empty() {
        PathBuf::from("/")
    } else {
        out
    }
}

/// Normalized pre-symlink lexical candidate paths for `spec`, plus a variant
/// carrying `resolved`'s extension if `spec` omitted it. Checking these in
/// `checked_fs_path` ensures a block naming a symlinked directory (such as
/// `/tmp/*` on macOS or an aliased tree) holds even if the JS resolver is
/// tampered with.
fn lexical_fs_candidates(
    spec: &str,
    referrer_dir: Option<&Path>,
    root: &Path,
    has_package_map: bool,
    resolved: &Path,
) -> Vec<PathBuf> {
    let raw = if spec.starts_with("./") || spec.starts_with("../") {
        referrer_dir.unwrap_or(root).join(spec)
    } else if spec.starts_with("file://") {
        match file_url_to_path(spec) {
            Ok(p) => p,
            Err(_) => return Vec::new(),
        }
    } else if spec.starts_with('/') {
        PathBuf::from(spec)
    } else if !has_package_map {
        root.join(spec)
    } else {
        return Vec::new();
    };
    let lexical = normalize_lexical_path(&raw);
    let mut candidates = vec![lexical.clone()];
    if let Some(ext) = resolved.extension().and_then(|e| e.to_str()) {
        let suffix = format!(".{}", ext.to_lowercase());
        if !lexical.to_string_lossy().to_lowercase().ends_with(&suffix) {
            let mut with_ext = lexical.into_os_string();
            with_ext.push(".");
            with_ext.push(ext);
            candidates.push(PathBuf::from(with_ext));
        }
    }
    candidates
}

/// Canonicalize `path` and return it unless `rules` (or any ancestor layer in
/// `layers`) block it under `path`, `canonical`, or any pre-symlink lexical
/// candidate in `lexical_candidates`, so a resolver cannot alias a blocked
/// file through a non-canonical spelling, a symlink, extension probing, or
/// case folding.
fn checked_fs_path(
    rules: &[crate::state::ImportRule],
    layers: &[usize],
    from: Option<&str>,
    path: PathBuf,
    lexical_candidates: &[PathBuf],
) -> Option<PathBuf> {
    let canonical = std::fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
    let ignore_case = path_folds_case(&canonical)
        || path_folds_case(&path)
        || lexical_candidates.iter().any(|c| path_folds_case(c));
    if fs_path_blocked(rules, layers, from, &path, ignore_case)
        || fs_path_blocked(rules, layers, from, &canonical, ignore_case)
        || lexical_candidates
            .iter()
            .any(|candidate| fs_path_blocked(rules, layers, from, candidate, ignore_case))
    {
        return None;
    }
    Some(canonical)
}

/// Whether `rules` (or any ancestor layer in `layers`) block `path` (or its
/// file URL) for `from`.
fn fs_path_blocked(
    rules: &[crate::state::ImportRule],
    layers: &[usize],
    from: Option<&str>,
    path: &Path,
    ignore_case: bool,
) -> bool {
    let url = file_url_from_path(path);
    let path_string = path.to_string_lossy();
    matches!(
        effective_directive(rules, layers, from, &[&path_string, &url], ignore_case),
        Some(ImportDirective::Block)
    )
}

/// Resolve a filesystem specifier to an absolute, canonical `PathBuf`.
///
/// Delegates to the JS `resolve_fn` callback registered by `internal:loader`.
/// Without it, resolution fails closed: there is no unchecked fallback.
/// The resolver runs in the importing Realm and may be tampered with, so its
/// answer is canonicalized and checked here under both spellings, pre-symlink
/// lexical candidates, and all ancestor rule layers.
fn resolve_fs_specifier(
    scope: &mut v8::PinScope,
    spec: &str,
    referrer_dir: Option<&Path>,
    from: Option<&str>,
) -> Option<PathBuf> {
    let unattributed = if from.is_none() {
        let state_rc = get_state(scope);
        let st = state_rc.borrow();
        let layers = st.entry_policy.effective_layers(st.import_rules.len());
        Some(crate::state::unattributed_rules_with_layers(
            &st.import_rules,
            &layers,
        ))
    } else {
        None
    };
    let (path, _) =
        resolve_fs_path_with_rules(scope, spec, referrer_dir, from, unattributed.clone());
    let path = path?;
    let lexical_candidates = {
        let state_rc = get_state(scope);
        let st = state_rc.borrow();
        lexical_fs_candidates(
            spec,
            referrer_dir,
            &st.process_env.root,
            st.package_map_json.is_some(),
            &path,
        )
    };
    // A path and its file URL name the same target. Evaluate them together so
    // an explicit path allow survives a deny-all baseline, while later target
    // denies still cover relative, package and symlink aliases.
    let checked = if let Some((ref view, ref view_layers)) = unattributed {
        checked_fs_path(view, view_layers, None, path, &lexical_candidates)
    } else {
        let state_rc = get_state(scope);
        let st = state_rc.borrow();
        let layers = st.entry_policy.effective_layers(st.import_rules.len());
        checked_fs_path(&st.import_rules, &layers, from, path, &lexical_candidates)
    };
    match checked {
        Some(path) => Some(path),
        // Name the specifier as written: the resolved or canonical path could
        // disclose where a blocked file lives.
        None => throw_none(
            scope,
            &format!("Import of '{spec}' is blocked in this Realm"),
        ),
    }
}

/// RAII guard restoring `FinoState::resolve_rules_override` when a scoped
/// resolution call finishes or throws.
struct ResolveRulesGuard {
    state: std::rc::Rc<std::cell::RefCell<crate::state::FinoState>>,
    prev: Option<crate::state::ResolveRulesOverride>,
}

impl ResolveRulesGuard {
    fn hit_block(&self) -> bool {
        self.state
            .borrow()
            .resolve_rules_override
            .as_ref()
            .is_some_and(|active| active.hit_block)
    }
}

impl Drop for ResolveRulesGuard {
    fn drop(&mut self) {
        self.state.borrow_mut().resolve_rules_override = self.prev.take();
    }
}

/// Resolve a filesystem specifier through the JS `resolve_fn` hook registered
/// by `internal:loader`. Fails closed when no resolver hook is installed.
/// When `rules_override` is `Some`, `importDirective` evaluates that rule view
/// for the duration of the call, and the returned bool reports whether
/// `importDirective` observed a `Block` directive during the call.
fn resolve_fs_path_with_rules(
    scope: &mut v8::PinScope,
    spec: &str,
    referrer_dir: Option<&Path>,
    from: Option<&str>,
    rules_override: Option<(Vec<ImportRule>, Vec<usize>)>,
) -> (Option<PathBuf>, bool) {
    let state_rc = get_state(scope);
    let (resolve_fn, root) = {
        let st = state_rc.borrow();
        let resolve_fn = st.resolve_fn.as_ref().map(|f| v8::Local::new(scope, f));
        let root = st.process_env.root.clone();
        (resolve_fn, root)
    };

    let Some(func) = resolve_fn else {
        throw_none::<()>(
            scope,
            &format!("Cannot resolve '{spec}': the module resolver is not installed"),
        );
        return (None, false);
    };

    let guard = rules_override.map(|(rules, layers)| {
        let prev = state_rc.borrow_mut().resolve_rules_override.replace(
            crate::state::ResolveRulesOverride {
                rules,
                layers,
                hit_block: false,
            },
        );
        ResolveRulesGuard {
            state: state_rc.clone(),
            prev,
        }
    });

    let Some(root_str) = v8::String::new(scope, &root.to_string_lossy()) else {
        return (None, false);
    };
    let Some(spec_str) = v8::String::new(scope, spec) else {
        return (None, false);
    };
    let spec_val: v8::Local<v8::Value> = spec_str.into();
    let this = v8::undefined(scope).into();
    let dir_val: v8::Local<v8::Value> = referrer_dir
        .and_then(|d| v8::String::new(scope, &d.to_string_lossy()))
        .map(|s| s.into())
        .unwrap_or_else(|| v8::null(scope).into());
    let from_val: v8::Local<v8::Value> = from
        .and_then(|f| v8::String::new(scope, f))
        .map(|s| s.into())
        .unwrap_or_else(|| v8::null(scope).into());
    let result = func
        .call(scope, this, &[spec_val, dir_val, root_str.into(), from_val])
        .and_then(|r| r.to_string(scope))
        .map(|s| PathBuf::from(s.to_rust_string_lossy(scope)));
    let hit_block = guard.as_ref().is_some_and(ResolveRulesGuard::hit_block);
    (result, hit_block)
}

/// Instantiate, evaluate, and settle a dynamic-import promise resolver.
///
/// Handles TLA by storing the resolver in `tla_resolvers` and chaining
/// `.then2()` on the eval promise; non-TLA modules resolve immediately.
fn settle_dynamic_import<'s>(
    tc: &mut v8::PinnedRef<'_, v8::TryCatch<'_, 's, v8::HandleScope<'_>>>,
    module: Option<v8::Local<'s, v8::Module>>,
    resolver: v8::Local<'s, v8::PromiseResolver>,
) {
    if let Some(m) = module {
        match instantiate_and_evaluate(tc, m) {
            Some(eval_result) if !tc.has_caught() => {
                let namespace = m.get_module_namespace();
                if let Ok(eval_promise) = v8::Local::<v8::Promise>::try_from(eval_result) {
                    // TLA: defer resolution until the eval Promise settles.
                    let state_rc = get_state(tc);
                    let id = {
                        let mut st = state_rc.borrow_mut();
                        let id = st.tla_resolvers.len() as u32;
                        st.tla_resolvers.push(Some((
                            v8::Global::new(tc, resolver),
                            v8::Global::new(tc, namespace),
                        )));
                        id
                    };
                    let id_val: v8::Local<v8::Value> = v8::Integer::new(tc, id as i32).into();
                    let fulfill_tmpl = v8::FunctionTemplate::builder(tla_fulfill_callback)
                        .data(id_val)
                        .build(tc);
                    let reject_tmpl = v8::FunctionTemplate::builder(tla_reject_callback)
                        .data(id_val)
                        .build(tc);
                    if let (Some(fulfill_fn), Some(reject_fn)) =
                        (fulfill_tmpl.get_function(tc), reject_tmpl.get_function(tc))
                    {
                        eval_promise.then2(tc, fulfill_fn, reject_fn);
                    }
                    // Don't resolve yet — the callbacks will settle the resolver.
                } else {
                    // Non-TLA: resolve immediately.
                    resolver.resolve(tc, namespace);
                }
            }
            _ => {
                let exc = tc.exception().unwrap_or_else(|| v8::undefined(tc).into());
                resolver.reject(tc, exc);
            }
        }
    } else {
        let exc = if tc.has_caught() {
            tc.exception().unwrap_or_else(|| v8::undefined(tc).into())
        } else {
            v8::String::new(tc, "dynamic import failed")
                .map(|s| -> v8::Local<v8::Value> { s.into() })
                .unwrap_or_else(|| v8::undefined(tc).into())
        };
        resolver.reject(tc, exc);
    }
}

fn get_or_load_builtin<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    spec: &str,
    from: Option<&str>,
    authority: ImportAuthority,
) -> Option<v8::Local<'s, v8::Module>> {
    get_or_load_builtin_inner(
        scope,
        spec,
        from,
        authority,
        &mut std::collections::HashSet::new(),
    )
}

fn get_or_load_builtin_inner<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    spec: &str,
    from: Option<&str>,
    authority: ImportAuthority,
    visited: &mut std::collections::HashSet<String>,
) -> Option<v8::Local<'s, v8::Module>> {
    use crate::state::resolve_directive_ignoring_blocks;

    let state_rc = get_state(scope);

    // Evaluate the import rule list (last-match-wins).
    //    The default rules in the root realm block `internal:*` from all
    //    importers except those whose specifier starts with `fino:` or
    //    `internal:`. Child realms inherit those rules automatically.
    //    Bypass Block rules only by the importing module's recorded authority:
    //    embedded builtins must reach other builtins regardless of Realm
    //    restrictions, but a module's name never confers that authority, and a
    //    downstream Block never shadows an earlier Remap/Facade/Source
    //    replacement into falling through to the real host builtin.
    let directive = {
        let st = state_rc.borrow();
        if authority.bypasses_block(spec) {
            resolve_directive_ignoring_blocks(&st.import_rules, from, spec).cloned()
        } else {
            let layers = st.entry_policy.effective_layers(st.import_rules.len());
            effective_directive(&st.import_rules, &layers, from, &[spec], false).cloned()
        }
    };
    load_with_directive(scope, spec, from, authority, directive, visited)
}

/// Load `spec` as `directive` (already resolved for `from`) directs.
fn load_with_directive<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    spec: &str,
    from: Option<&str>,
    authority: ImportAuthority,
    directive: Option<ImportDirective>,
    visited: &mut std::collections::HashSet<String>,
) -> Option<v8::Local<'s, v8::Module>> {
    let state_rc = get_state(scope);

    // Cached modules retain identity, never the previous importer's authority.
    if !matches!(
        directive,
        Some(ImportDirective::Block | ImportDirective::Remap { .. })
    ) {
        let cached = {
            let st = state_rc.borrow();
            st.builtin_cache.get(spec).map(|m| v8::Local::new(scope, m))
        };
        if let Some(m) = cached {
            return Some(m);
        }
    }

    match directive {
        Some(ImportDirective::Block) => {
            let msg = v8::String::new(
                scope,
                &format!("Import of '{spec}' is blocked in this Realm"),
            )?;
            let exc = v8::Exception::error(scope, msg);
            scope.throw_exception(exc);
            return None;
        }

        Some(ImportDirective::Remap { target }) => {
            const MAX_REMAP_DEPTH: usize = 64;
            if visited.len() >= MAX_REMAP_DEPTH {
                let msg = v8::String::new(
                    scope,
                    &format!("Remap chain for '{spec}' exceeds maximum depth ({MAX_REMAP_DEPTH})"),
                )?;
                let exc = v8::Exception::error(scope, msg);
                scope.throw_exception(exc);
                return None;
            }
            if !visited.insert(spec.to_string()) {
                // Already in the resolution chain — circular Remap detected.
                let msg = v8::String::new(
                    scope,
                    &format!("Import of '{spec}' has a circular Remap rule"),
                )?;
                let exc = v8::Exception::error(scope, msg);
                scope.throw_exception(exc);
                return None;
            }
            return get_or_load_builtin_inner(scope, &target, from, authority, visited);
        }

        Some(ImportDirective::Source { code, source_map }) => {
            let bootstrap_blocked = {
                let st = state_rc.borrow();
                st.bootstrapping && !st.entry_policy.allow_bootstrap_source
            };
            if bootstrap_blocked {
                return throw_none(
                    scope,
                    &format!("Module '{spec}' cannot execute source code during Realm bootstrap"),
                );
            }
            // Source text is authored by whoever wrote the rule, so its imports
            // obey this Realm's rules whatever specifier it is given.
            let source_map_url = register_source_map_from_json(scope, spec, &source_map);
            let m = compile_source_module(scope, &code, spec, source_map_url.as_deref())?;
            if let Some(id) = m.script_id() {
                let mut st = state_rc.borrow_mut();
                if let Some(path) = source_specifier_path(spec) {
                    st.module_paths.insert(id, path);
                } else {
                    // Record the specifier so `from`-clause matching works when
                    // this module imports something else.
                    st.builtin_specifiers.insert(id, spec.to_string());
                }
            }
            let global = v8::Global::new(scope, m);
            state_rc
                .borrow_mut()
                .builtin_cache
                .insert(spec.to_string(), global);
            return Some(m);
        }

        Some(ImportDirective::Facade(synthetic_spec)) => {
            let bootstrap_blocked = synthetic_spec.source.is_some() && {
                let st = state_rc.borrow();
                st.bootstrapping && !st.entry_policy.allow_bootstrap_source
            };
            if bootstrap_blocked {
                return throw_none(
                    scope,
                    &format!("Facade '{spec}' cannot execute custom source during Realm bootstrap"),
                );
            }
            // The generated module names itself by this specifier, so it must
            // not pose as a private builtin to `from`-scoped rules.
            if synthetic_spec.specifier.starts_with("internal:") {
                return throw_none(
                    scope,
                    &format!(
                        "Facade specifier '{}' names a private builtin",
                        synthetic_spec.specifier
                    ),
                );
            }
            let (code, source_map_url, module_authority) = if let Some(module_specifier) =
                &synthetic_spec.module
            {
                // A registered body is compiled with builtin authority under an
                // arbitrary name, so only modules built to be exposed to a less
                // privileged Realm may serve as one.
                if !module_specifier.starts_with(GUEST_BUILTIN_PREFIX) {
                    let msg = v8::String::new(
                        scope,
                        &format!(
                            "Facade module '{module_specifier}' must be a {GUEST_BUILTIN_PREFIX}* builtin"
                        ),
                    )?;
                    let exc = v8::Exception::error(scope, msg);
                    scope.throw_exception(exc);
                    return None;
                }
                match find_builtin(module_specifier.as_str()) {
                    Some((
                        _,
                        BuiltinKind::Source {
                            code,
                            source_map_url,
                            ..
                        },
                    )) => (
                        (*code).to_string(),
                        Some(*source_map_url),
                        ImportAuthority::Builtin,
                    ),
                    Some(_) => {
                        let msg = v8::String::new(
                            scope,
                            &format!("Facade module '{module_specifier}' is not a source builtin"),
                        )?;
                        let exc = v8::Exception::error(scope, msg);
                        scope.throw_exception(exc);
                        return None;
                    }
                    None => {
                        let msg = v8::String::new(
                            scope,
                            &format!("Facade module '{module_specifier}' is not registered"),
                        )?;
                        let exc = v8::Exception::error(scope, msg);
                        scope.throw_exception(exc);
                        return None;
                    }
                }
            } else {
                (
                    crate::realm::synthetic::create_module_source(&synthetic_spec),
                    None,
                    crate::realm::synthetic::stub_authority(&synthetic_spec),
                )
            };
            if let Some(source_map_url) = source_map_url {
                register_embedded_source_map(scope, &synthetic_spec.specifier, source_map_url);
            }
            // Compile with the facade specifier so import-rule `from`-clause
            // matching and `import.meta.url` identify the facade. Generated and
            // custom bodies may reach only the Facade RPC runtime.
            let m = compile_module_with_authority(
                scope,
                &code,
                &synthetic_spec.specifier,
                source_map_url,
                module_authority,
            )?;
            if let Some(id) = m.script_id() {
                state_rc
                    .borrow_mut()
                    .builtin_specifiers
                    .insert(id, synthetic_spec.specifier.clone());
            }
            // Cache under the name this rule matched: keying by the Facade's
            // own specifier would let it shadow an unrelated builtin.
            let global = v8::Global::new(scope, m);
            state_rc
                .borrow_mut()
                .builtin_cache
                .insert(spec.to_string(), global);
            return Some(m);
        }

        Some(ImportDirective::Installed {
            specifier: installed_spec,
        }) => {
            // Module should be in cache (installed via SyntheticModule.install()).
            // Reaching here means the cache check at step 1 missed — the module
            // was uninstalled without removing the directive (shouldn't happen).
            let msg = v8::String::new(
                scope,
                &format!("SyntheticModule '{installed_spec}' is not installed"),
            )?;
            let exc = v8::Exception::error(scope, msg);
            scope.throw_exception(exc);
            return None;
        }

        Some(ImportDirective::Inherit) | None => {
            // Fall through to BUILTINS below.
        }
    }

    if !spec.starts_with("fino:") && !spec.starts_with("internal:") {
        let directory = from
            .and_then(source_specifier_path)
            .and_then(|path| path.parent().map(Path::to_path_buf));
        let path = resolve_fs_specifier(scope, spec, directory.as_deref(), from)?;
        return get_or_load_fs_module(scope, &path);
    }
    load_registered_builtin(scope, spec, from)
}

/// Load a builtin from the static registry, ignoring import rules.
fn load_registered_builtin<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    spec: &str,
    from: Option<&str>,
) -> Option<v8::Local<'s, v8::Module>> {
    let state_rc = get_state(scope);
    let cached = {
        let st = state_rc.borrow();
        st.builtin_cache.get(spec).map(|m| v8::Local::new(scope, m))
    };
    if let Some(m) = cached {
        return Some(m);
    }

    // 3. Fall back to the static BUILTINS registry. An unresolved specifier must
    // throw: returning None with no pending exception makes every downstream
    // rejection carry `undefined`, which names nothing and reads as success to
    // callers that test the error value.
    let Some(entry) = find_builtin(spec) else {
        let from = from
            .map(|f| format!(" imported from '{f}'"))
            .unwrap_or_default();
        let msg = v8::String::new(scope, &format!("Cannot find module '{spec}'{from}"))?;
        let exc = v8::Exception::error(scope, msg);
        scope.throw_exception(exc);
        return None;
    };
    let (spec_key, kind) = entry;

    let module = match kind {
        BuiltinKind::Source {
            code,
            source_map_url,
            path,
        } => {
            let m = if let Some(m) = load_builtin_source_override(scope, spec, path) {
                m
            } else {
                register_embedded_source_map(scope, spec, source_map_url);
                compile_builtin_module(scope, code, spec, Some(source_map_url))?
            };
            if let Some(id) = m.script_id() {
                state_rc
                    .borrow_mut()
                    .builtin_specifiers
                    .insert(id, spec_key.to_string());
            }
            m
        }
        BuiltinKind::Synthetic(factory) => factory(scope),
    };

    let global = v8::Global::new(scope, module);
    state_rc
        .borrow_mut()
        .builtin_cache
        .insert(spec_key.to_string(), global);
    Some(module)
}

fn get_or_load_fs_module<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    path: &Path,
) -> Option<v8::Local<'s, v8::Module>> {
    let state_rc = get_state(scope);

    let cached = {
        let st = state_rc.borrow();
        st.fs_cache.get(path).map(|m| v8::Local::new(scope, m))
    };
    if let Some(m) = cached {
        return Some(m);
    }

    let module = load_fs_module_uncached(scope, path)?;

    if let Some(id) = module.script_id() {
        state_rc
            .borrow_mut()
            .module_paths
            .insert(id, path.to_path_buf());
    }

    let global = v8::Global::new(scope, module);
    state_rc
        .borrow_mut()
        .fs_cache
        .insert(path.to_path_buf(), global);
    Some(module)
}

fn load_fs_module_uncached<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    path: &Path,
) -> Option<v8::Local<'s, v8::Module>> {
    let resource_name = file_url_from_path(path);
    let text = std::fs::read_to_string(path).ok()?;

    if is_json(path) {
        let escaped = escape_js_string(&text);
        let src = format!("export default JSON.parse('{escaped}');");
        compile_source_module(scope, &src, &resource_name, None)
    } else if is_typescript(path) || is_mdx(path) || is_sql(path) {
        let stripped = transpile_typescript(scope, path, &text)?;
        let source_map_url = register_source_map_from_json(scope, &resource_name, &stripped.map);
        compile_source_module(
            scope,
            &stripped.code,
            &resource_name,
            source_map_url.as_deref(),
        )
    } else {
        compile_source_module(scope, &text, &resource_name, None)
    }
}

/// Compile a JS string as a V8 ES module with the given resource name (URL).
///
/// Stores `resource_name` in V8's host-defined options (`PrimitiveArray[0]`)
/// so the dynamic-import callback can reliably identify the referrer
/// regardless of how the code was invoked (module, eval, etc.).
/// Compile author-supplied module source with `User` import authority.
pub fn compile_source_module<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    source_text: &str,
    resource_name: &str,
    source_map_url: Option<&str>,
) -> Option<v8::Local<'s, v8::Module>> {
    compile_module_with_authority(
        scope,
        source_text,
        resource_name,
        source_map_url,
        ImportAuthority::User,
    )
}

/// Compile embedded runtime source with `Builtin` import authority.
pub fn compile_builtin_module<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    source_text: &str,
    resource_name: &str,
    source_map_url: Option<&str>,
) -> Option<v8::Local<'s, v8::Module>> {
    compile_module_with_authority(
        scope,
        source_text,
        resource_name,
        source_map_url,
        ImportAuthority::Builtin,
    )
}

/// Compile a module and bind `authority` to its record.
///
/// Static imports read the authority by script id; dynamic imports read the
/// copy stored in the host-defined options, which page code cannot forge.
pub fn compile_module_with_authority<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    source_text: &str,
    resource_name: &str,
    source_map_url: Option<&str>,
    authority: ImportAuthority,
) -> Option<v8::Local<'s, v8::Module>> {
    let module =
        compile_module_record(scope, source_text, resource_name, source_map_url, authority)?;
    // Script ids may repeat for recompiled text; never let a stale grant
    // outlive the module it described. A bare isolate has no grants to keep.
    let state_rc = scope
        .get_slot::<std::rc::Rc<std::cell::RefCell<crate::state::FinoState>>>()
        .cloned();
    if let Some(id) = module.script_id()
        && let Some(state_rc) = state_rc
    {
        let mut st = state_rc.borrow_mut();
        if authority == ImportAuthority::User {
            st.module_authority.remove(&id);
        } else {
            st.module_authority.insert(id, authority);
        }
    }
    Some(module)
}

fn compile_module_record<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    source_text: &str,
    resource_name: &str,
    source_map_url: Option<&str>,
    authority: ImportAuthority,
) -> Option<v8::Local<'s, v8::Module>> {
    let name = v8::String::new(scope, resource_name)?;
    let source_map_url = source_map_url
        .and_then(|url| v8::String::new(scope, url))
        .map(|value| value.into());
    let hdo = v8::PrimitiveArray::new(scope, 2);
    hdo.set(scope, 0, name.into());
    let authority_code = v8::Integer::new(scope, authority.code());
    hdo.set(scope, 1, authority_code.into());
    let origin = v8::ScriptOrigin::new(
        scope,
        name.into(),
        0,
        0,
        false,
        -1,
        source_map_url,
        false,
        false,
        true,
        Some(hdo.into()),
    );
    let source_str = v8::String::new(scope, source_text)?;
    let mut source = v8::script_compiler::Source::new(source_str, Some(&origin));
    v8::script_compiler::compile_module(scope, &mut source)
}

pub fn register_source_map(scope: &mut v8::PinScope, resource_name: &str, map: SourceMap) {
    get_state(scope).borrow_mut().source_maps.insert(
        resource_name.to_string(),
        crate::state::SourceMapCache::new(map),
    );
}

/// Decode and register a runtime-produced source map, returning the `data:`
/// URL to compile the module with, or `None` when the JSON is not a map.
pub fn register_source_map_from_json(
    scope: &mut v8::PinScope,
    resource_name: &str,
    source_map_json: &str,
) -> Option<String> {
    let map = SourceMap::from_json_string(source_map_json).ok()?;
    let url = map.to_data_url();
    register_source_map(scope, resource_name, map);
    Some(url)
}

/// Register a builtin's build-time source map without decoding it; stack-trace
/// mapping and `getSourceMap` decode it on first use.
pub fn register_embedded_source_map(
    scope: &mut v8::PinScope,
    resource_name: &str,
    source_map_url: &'static str,
) {
    get_state(scope).borrow_mut().source_maps.insert(
        resource_name.to_string(),
        crate::state::SourceMapCache::from_data_url(source_map_url),
    );
}

/// Register a module's script_id as a builtin so `internal:*` imports are
/// allowed from it.
/// Register a runtime module compiled with [`compile_builtin_module`] under its
/// builtin specifier for relative imports, `from` matching and `import.meta.url`.
pub fn register_as_builtin(scope: &mut v8::PinScope, module: v8::Local<v8::Module>, spec: &str) {
    if let Some(id) = module.script_id() {
        get_state(scope)
            .borrow_mut()
            .builtin_specifiers
            .insert(id, spec.to_string());
    }
}

fn instantiate_and_evaluate<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    module: v8::Local<'s, v8::Module>,
) -> Option<v8::Local<'s, v8::Value>> {
    use v8::ModuleStatus;
    match module.get_status() {
        ModuleStatus::Uninstantiated => {
            module.instantiate_module(scope, resolve_module_callback)?;
            module.evaluate(scope)
        }
        ModuleStatus::Instantiated => module.evaluate(scope),
        ModuleStatus::Evaluated => Some(v8::undefined(scope).into()),
        _ => Some(v8::undefined(scope).into()),
    }
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

fn file_url_to_path(specifier: &str) -> Result<PathBuf, String> {
    let rest = specifier
        .strip_prefix("file://")
        .ok_or_else(|| "Invalid file URL: missing file:// scheme".to_string())?;
    let path = if rest.starts_with('/') {
        rest
    } else if rest.starts_with("localhost/") {
        &rest["localhost".len()..]
    } else {
        return Err("Invalid file URL: non-local hosts are not supported".to_string());
    };
    Ok(PathBuf::from(percent_decode_file_url_path(path)?))
}

fn file_url_from_path(path: &Path) -> String {
    let mut url = String::from("file://");
    for byte in path.to_string_lossy().as_bytes() {
        match *byte {
            b'/' | b'0'..=b'9' | b'A'..=b'Z' | b'a'..=b'z' | b'-' | b'.' | b'_' | b'~' => {
                url.push(*byte as char);
            }
            _ => {
                url.push('%');
                url.push(hex_digit(byte >> 4));
                url.push(hex_digit(byte & 0x0f));
            }
        }
    }
    url
}

fn percent_decode_file_url_path(path: &str) -> Result<String, String> {
    let bytes = path.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err("Invalid file URL: malformed percent escape".to_string());
            }
            let hi = hex_value(bytes[i + 1])
                .ok_or_else(|| "Invalid file URL: malformed percent escape".to_string())?;
            let lo = hex_value(bytes[i + 2])
                .ok_or_else(|| "Invalid file URL: malformed percent escape".to_string())?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| "Invalid file URL: decoded path is not UTF-8".to_string())
}

fn hex_digit(value: u8) -> char {
    match value {
        0..=9 => (b'0' + value) as char,
        10..=15 => (b'A' + value - 10) as char,
        _ => unreachable!(),
    }
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn is_typescript(path: &Path) -> bool {
    matches!(
        path.extension().and_then(|e| e.to_str()),
        Some("ts" | "tsx" | "mts" | "cts" | "jsx")
    )
}

fn is_json(path: &Path) -> bool {
    path.extension().and_then(|e| e.to_str()) == Some("json")
}

fn is_mdx(path: &Path) -> bool {
    path.extension().and_then(|e| e.to_str()) == Some("mdx")
}

fn is_sql(path: &Path) -> bool {
    path.extension().and_then(|e| e.to_str()) == Some("sql")
}

fn escape_js_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 16);
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '\'' => out.push_str("\\'"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\0' => out.push_str("\\0"),
            c => out.push(c),
        }
    }
    out
}

struct TranspiledSource {
    code: String,
    map: String,
}

fn transpile_typescript(
    scope: &mut v8::PinScope,
    path: &Path,
    source_text: &str,
) -> Option<TranspiledSource> {
    let func = {
        let state_rc = get_state(scope);
        let state = state_rc.borrow();
        state
            .transpile_fn
            .as_ref()
            .map(|f| v8::Local::new(scope, f))
    };
    let Some(func) = func else {
        throw_loader_error(
            scope,
            "TypeScript transpile hook is not registered; internal:loader did not initialize",
        );
        return None;
    };

    let source = v8::String::new(scope, source_text)?;
    let filename = v8::String::new(scope, &path.to_string_lossy())?;
    let this = v8::undefined(scope).into();
    let value = func.call(scope, this, &[source.into(), filename.into()])?;
    let object = match v8::Local::<v8::Object>::try_from(value) {
        Ok(object) => object,
        Err(_) => {
            throw_loader_error(
                scope,
                "TypeScript transpile hook returned a non-object value",
            );
            return None;
        }
    };

    let Some(code) = crate::v8util::get_object_string(scope, object, "code") else {
        throw_loader_error(scope, "TypeScript transpile hook did not return code");
        return None;
    };
    let Some(map) = crate::v8util::get_object_string(scope, object, "map") else {
        throw_loader_error(
            scope,
            "TypeScript transpile hook did not return a source map",
        );
        return None;
    };
    Some(TranspiledSource { code, map })
}

fn throw_loader_error(scope: &mut v8::PinScope, message: &str) {
    crate::v8util::throw_error(scope, message);
}

#[cfg(test)]
mod tests {
    use super::{
        BuiltinKind, EXPLICIT_BUILTINS, SOURCE_BUILTINS, builtin_source_path, checked_fs_path,
        effective_directive, find_builtin, lexical_fs_candidates, pathconf_result_folds_case,
        subtree_blocked, subtree_blocked_with_layers,
    };
    use crate::state::{ImportDirective, ImportPattern, ImportRule};
    use std::path::{Path, PathBuf};

    fn rule(pattern: &str, directive: ImportDirective) -> ImportRule {
        ImportRule {
            from: None,
            pattern: ImportPattern::parse(pattern),
            directive,
        }
    }

    #[test]
    fn a_directory_is_blocked_only_when_nothing_beneath_it_is_allowed() {
        let rules = vec![
            rule("*", ImportDirective::Block),
            rule("/x/pub/a.ts", ImportDirective::Inherit),
            rule("/x/secret/*", ImportDirective::Block),
            rule("file:///x/secret/open/*", ImportDirective::Inherit),
        ];
        assert!(!subtree_blocked(&rules, None, "/x/", false));
        assert!(!subtree_blocked(&rules, None, "/x/pub/", false));
        assert!(subtree_blocked(&rules, None, "/y/", false));
        assert!(!subtree_blocked(&rules, None, "/x/secret/", false));
        assert!(subtree_blocked(&rules, None, "/x/secret/shut/", false));
        assert!(!subtree_blocked(&rules, None, "/x/secret/open/", false));
        assert!(!subtree_blocked(&[], None, "/x/", false));
    }

    #[test]
    fn a_later_allow_in_another_case_opens_a_folded_directory() {
        let rules = vec![
            rule("/x/secret/*", ImportDirective::Block),
            rule("/x/SECRET/open/*", ImportDirective::Inherit),
        ];
        assert!(subtree_blocked(&rules, None, "/x/secret/", false));
        assert!(!subtree_blocked(&rules, None, "/x/Secret/", true));
        assert!(subtree_blocked(&rules, None, "/x/Secret/shut/", true));
    }

    #[test]
    fn ancestor_block_cannot_be_shadowed_by_child_inherit_in_another_case() {
        // Parent (layer 1) blocks `/x/secret/*`; child (layer 2) adds
        // `Inherit("/x/SECRET/*")`; grandchild inherits both.
        let rules = vec![
            rule("/x/secret/*", ImportDirective::Block),
            rule("/x/SECRET/*", ImportDirective::Inherit),
        ];
        let layers = [1, 2];
        assert!(matches!(
            effective_directive(&rules, &layers, None, &["/x/SECRET/a.ts"], true),
            Some(ImportDirective::Block)
        ));
        assert!(subtree_blocked_with_layers(
            &rules,
            &layers,
            None,
            "/x/SECRET/",
            true
        ));
    }

    #[test]
    fn private_source_under_deny_all_ancestor_stays_routed() {
        let rules = vec![
            rule("*", ImportDirective::Block),
            rule(
                "virtual-pkg",
                ImportDirective::Source {
                    code: "export {};".to_string(),
                    source_map: String::new(),
                },
            ),
        ];
        assert!(matches!(
            effective_directive(&rules, &[1], None, &["virtual-pkg"], false),
            Some(ImportDirective::Source { .. })
        ));
        // An explicit ancestor block on the same name still wins.
        let explicit = vec![
            rule("virtual-pkg", ImportDirective::Block),
            rule(
                "virtual-pkg",
                ImportDirective::Source {
                    code: "export {};".to_string(),
                    source_map: String::new(),
                },
            ),
        ];
        assert!(matches!(
            effective_directive(&explicit, &[1], None, &["virtual-pkg"], false),
            Some(ImportDirective::Block)
        ));
    }

    #[test]
    fn shadowed_intermediate_allow_keeps_subtree_blocked() {
        let shadowed = vec![
            rule("/x/shadow/*", ImportDirective::Block),
            rule("/x/shadow/sub/*", ImportDirective::Inherit),
            rule("/x/shadow/sub/*", ImportDirective::Block),
        ];
        assert!(subtree_blocked(&shadowed, None, "/x/shadow/", false));
        assert!(subtree_blocked(&shadowed, None, "/x/shadow/", true));

        let shadowed_folded = vec![
            rule("/x/shadow/*", ImportDirective::Block),
            rule("/x/shadow/sub/*", ImportDirective::Inherit),
            rule("/x/SHADOW/SUB/*", ImportDirective::Block),
        ];
        assert!(!subtree_blocked(
            &shadowed_folded,
            None,
            "/x/shadow/",
            false
        ));
        assert!(subtree_blocked(&shadowed_folded, None, "/x/shadow/", true));

        // Partial re-block leaves sibling paths under sub/ open.
        let partial = vec![
            rule("/x/shadow/*", ImportDirective::Block),
            rule("/x/shadow/sub/*", ImportDirective::Inherit),
            rule("/x/shadow/sub/secret.ts", ImportDirective::Block),
        ];
        assert!(!subtree_blocked(&partial, None, "/x/shadow/", false));

        // Re-allow deeper inside a re-blocked prefix re-opens the directory.
        let reopened = vec![
            rule("/x/shadow/*", ImportDirective::Block),
            rule("/x/shadow/sub/*", ImportDirective::Inherit),
            rule("/x/shadow/sub/*", ImportDirective::Block),
            rule("/x/shadow/sub/open.ts", ImportDirective::Inherit),
        ];
        assert!(!subtree_blocked(&reopened, None, "/x/shadow/", false));

        // An exact block on the directory path itself does not block its subtree.
        let exact_dir = vec![rule("/x/shadow/", ImportDirective::Block)];
        assert!(!subtree_blocked(&exact_dir, None, "/x/shadow/", false));
    }

    #[test]
    fn pathconf_result_fails_safe_on_errors() {
        assert_eq!(pathconf_result_folds_case(1, None), Some(false));
        assert_eq!(pathconf_result_folds_case(0, None), Some(true));
        assert_eq!(pathconf_result_folds_case(-1, None), Some(true));
        for err in [libc::EACCES, libc::EPERM, libc::EINVAL, libc::ENOTSUP] {
            assert_eq!(
                pathconf_result_folds_case(-1, Some(err)),
                Some(true),
                "errno {err} must fail safe to case-insensitive"
            );
        }
        assert_eq!(pathconf_result_folds_case(-1, Some(libc::ENOENT)), None);
        assert_eq!(pathconf_result_folds_case(-1, Some(libc::ENOTDIR)), None);
    }

    #[test]
    fn lexical_candidates_preserve_symlink_prefix_and_matched_extension() {
        let candidates = lexical_fs_candidates(
            "/root/alias/secret/present",
            None,
            Path::new("/root"),
            false,
            Path::new("/root/real/secret/present.ts"),
        );
        assert_eq!(
            candidates,
            vec![
                PathBuf::from("/root/alias/secret/present"),
                PathBuf::from("/root/alias/secret/present.ts"),
            ]
        );
        // Extension already present is not duplicated, and `..` is collapsed.
        let with_ext = lexical_fs_candidates(
            "/tmp/dir/a/../SECRET/present.ts",
            None,
            Path::new("/tmp/dir"),
            false,
            Path::new("/private/tmp/dir/secret/present.ts"),
        );
        assert_eq!(with_ext, vec![PathBuf::from("/tmp/dir/SECRET/present.ts")]);

        // Defense-in-depth: checked_fs_path refuses a canonical path when the
        // pre-symlink lexical candidate (with matched extension) is blocked.
        let rules = vec![rule(
            "/root/alias/secret/present.ts",
            ImportDirective::Block,
        )];
        assert!(
            checked_fs_path(
                &rules,
                &[],
                None,
                PathBuf::from("/root/real/secret/present.ts"),
                &candidates,
            )
            .is_none()
        );
    }

    #[test]
    fn generated_source_builtins_preserve_invariants() {
        assert!(
            SOURCE_BUILTINS.len() > 600,
            "expected hundreds of generated source builtins, found {}",
            SOURCE_BUILTINS.len()
        );

        // SOURCE_BUILTINS must be strictly sorted by specifier so binary search
        // and deterministic builds stay valid.
        for pair in SOURCE_BUILTINS.windows(2) {
            assert!(
                pair[0].0 < pair[1].0,
                "SOURCE_BUILTINS out of order or duplicate: {:?} >= {:?}",
                pair[0].0,
                pair[1].0
            );
        }

        // No overlap between explicit and generated builtin tables.
        for (explicit_spec, _) in EXPLICIT_BUILTINS {
            assert!(
                SOURCE_BUILTINS
                    .binary_search_by_key(explicit_spec, |(s, _)| *s)
                    .is_err(),
                "explicit builtin {explicit_spec:?} duplicated in SOURCE_BUILTINS"
            );
            assert!(find_builtin(explicit_spec).is_some());
        }

        // Every generated entry uses a valid scheme, keeps js/internal/* private,
        // excludes internal:main (compiled inline), and is found via find_builtin.
        for (spec, kind) in SOURCE_BUILTINS {
            assert!(
                spec.starts_with("fino:") || spec.starts_with("internal:"),
                "unexpected builtin scheme: {spec:?}"
            );
            assert_ne!(*spec, "internal:main");
            assert!(find_builtin(spec).is_some());
            match kind {
                BuiltinKind::Source { path, .. } => {
                    if path.starts_with("internal/") {
                        assert!(
                            spec.starts_with("internal:"),
                            "js/{path} leaked into public fino:* surface as {spec:?}"
                        );
                    }
                }
                BuiltinKind::Synthetic(_) => {
                    panic!("SOURCE_BUILTINS must only contain source builtins: {spec:?}");
                }
            }
        }

        // Spot-check key public/internal boundaries, index barrels, and aliases.
        assert_eq!(builtin_source_path("fino:file"), Some("file/fs"));
        assert_eq!(builtin_source_path("fino:realm"), Some("realm/index"));
        assert_eq!(builtin_source_path("fino:net/http"), Some("net/http"));
        assert_eq!(
            builtin_source_path("fino:net/http/eventsource"),
            Some("globals/eventsource")
        );
        assert_eq!(
            builtin_source_path("internal:net/http/wire"),
            Some("net/http/index")
        );
        assert_eq!(
            builtin_source_path("internal:net/http/h2"),
            Some("net/http/h2")
        );
        assert_eq!(
            builtin_source_path("fino:data/arrow/cdata"),
            Some("data/arrow/cdata")
        );
        assert_eq!(builtin_source_path("fino:bench"), Some("test/bench"));
        assert_eq!(builtin_source_path("fino:test/bench"), Some("test/bench"));
        assert_eq!(
            builtin_source_path("internal:runtime/loop-backend"),
            Some("internal/runtime/loop-backend")
        );
        assert!(find_builtin("fino:profiler").is_some());
        assert!(find_builtin("fino:net/http/h2").is_none());
        assert!(find_builtin("fino:net/http/driver").is_none());
    }
}
