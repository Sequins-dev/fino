//! V8 host module callbacks (`resolve_module_callback`, `init_import_meta_callback`,
//! `dynamic_import_callback`) and the `internal:loader-hooks` synthetic module.

use std::path::{Path, PathBuf};

use crate::state::{ImportAuthority, ImportDirective, ImportPattern, ImportRule, get_state};

use super::compile::{
    get_or_load_builtin, get_or_load_fs_module, instantiate_and_evaluate, load_registered_builtin,
    load_with_directive,
};
use super::registry::{
    BUILTIN_ASSETS, BUILTIN_DIGEST, BuiltinKind, all_builtins, find_builtin,
    resolve_builtin_relative,
};
use super::resolve::{
    checked_fs_path, effective_directive, file_url_from_path, file_url_to_path,
    lexical_fs_candidates, resolve_fs_path_with_rules, resolve_fs_specifier, source_specifier_path,
    subtree_blocked_with_layers,
};
use super::throw_none;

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
        "loadBuiltinSync",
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
    crate::set_fn!(scope, module, "loadBuiltinSync", load_builtin_sync);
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

/// Synchronously load, instantiate, and evaluate a synchronous builtin module
/// on behalf of `internal:loader`, returning its namespace object.
///
/// Lets `internal:loader` defer heavy transpiler builtins (`fino:format/mdx`,
/// `fino:database/sql`) until a `.mdx` or `.sql` module is actually compiled.
fn load_builtin_sync(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let Some(spec) = args
        .get(0)
        .to_string(scope)
        .map(|s| s.to_rust_string_lossy(scope))
    else {
        return;
    };
    if !spec.starts_with("fino:") && !spec.starts_with("internal:") {
        let _ = throw_none::<()>(
            scope,
            &format!("loadBuiltinSync: '{spec}' is not a builtin specifier"),
        );
        return;
    }
    let Some(module) = get_or_load_builtin(
        scope,
        &spec,
        Some("internal:loader"),
        ImportAuthority::Builtin,
    ) else {
        return;
    };
    if instantiate_and_evaluate(scope, module).is_none() {
        return;
    }
    if module.is_graph_async() {
        let _ = throw_none::<()>(
            scope,
            &format!("loadBuiltinSync: builtin '{spec}' uses top-level await"),
        );
        return;
    }
    rv.set(module.get_module_namespace());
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
    let Some(source_value) = v8::String::new(scope, &source) else {
        rv.set(v8::null(scope).into());
        return;
    };
    obj.set(scope, source_key.into(), source_value.into());
    crate::set_num_prop!(scope, obj, "line", mapped_line + 1);
    crate::set_num_prop!(scope, obj, "column", mapped_column + 1);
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
            return throw_none(
                scope,
                &format!(
                    "Relative builtin import '{raw_spec}' from '{referrer_spec}' did not match another builtin; use file:// to load disk files"
                ),
            );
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
                matches!(dir, Some(ImportDirective::Block))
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
        while st.tla_resolvers.last().is_some_and(|e| e.is_none()) {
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
        while st.tla_resolvers.last().is_some_and(|e| e.is_none()) {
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

/// Load a Realm's entry module with its creator's authority.
///
/// A recipe-authorized runtime entry is loaded straight from the builtin
/// registry, so no rule can redirect it; the host's own Realms load theirs as
/// the bootstrap's import. Otherwise the entry is resolved the way its creator
/// would resolve it: the child's rules may define or redirect the name, but
/// anything they leave to the creator's Realm — a builtin, a file, or a parent
/// rule — must be one the creator's rules (`import_rules[..inherited_rules]`)
/// admit, evaluated for the creating module. Private builtins are never an
/// unprivileged entry.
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
