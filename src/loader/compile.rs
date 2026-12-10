//! Module compilation, transpilation, source-map registration, caching, and instantiation.

use std::path::Path;

use oxc_sourcemap::SourceMap;

use crate::state::{ImportAuthority, ImportDirective, get_state};

use super::hooks::resolve_module_callback;
use super::registry::{
    BuiltinKind, GUEST_BUILTIN_PREFIX, find_builtin, load_builtin_source_override,
};
use super::resolve::{
    effective_directive, file_url_from_path, resolve_fs_specifier, source_specifier_path,
};
use super::throw_none;

pub(super) fn get_or_load_builtin<'s>(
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
pub(super) fn load_with_directive<'s>(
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
            return throw_none(
                scope,
                &format!("Import of '{spec}' is blocked in this Realm"),
            );
        }

        Some(ImportDirective::Remap { target }) => {
            const MAX_REMAP_DEPTH: usize = 64;
            if visited.len() >= MAX_REMAP_DEPTH {
                return throw_none(
                    scope,
                    &format!("Remap chain for '{spec}' exceeds maximum depth ({MAX_REMAP_DEPTH})"),
                );
            }
            if !visited.insert(spec.to_string()) {
                // Already in the resolution chain — circular Remap detected.
                return throw_none(
                    scope,
                    &format!("Import of '{spec}' has a circular Remap rule"),
                );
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
                    return throw_none(
                        scope,
                        &format!(
                            "Facade module '{module_specifier}' must be a {GUEST_BUILTIN_PREFIX}* builtin"
                        ),
                    );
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
                        return throw_none(
                            scope,
                            &format!("Facade module '{module_specifier}' is not a source builtin"),
                        );
                    }
                    None => {
                        return throw_none(
                            scope,
                            &format!("Facade module '{module_specifier}' is not registered"),
                        );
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
            return throw_none(
                scope,
                &format!("SyntheticModule '{installed_spec}' is not installed"),
            );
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
pub(super) fn load_registered_builtin<'s>(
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
        return throw_none(scope, &format!("Cannot find module '{spec}'{from}"));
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

pub(super) fn get_or_load_fs_module<'s>(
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

pub(super) fn instantiate_and_evaluate<'s>(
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
        return throw_none(
            scope,
            "TypeScript transpile hook is not registered; internal:loader did not initialize",
        );
    };

    let source = v8::String::new(scope, source_text)?;
    let filename = v8::String::new(scope, &path.to_string_lossy())?;
    let this = v8::undefined(scope).into();
    let value = func.call(scope, this, &[source.into(), filename.into()])?;
    let object = match v8::Local::<v8::Object>::try_from(value) {
        Ok(object) => object,
        Err(_) => {
            return throw_none(
                scope,
                "TypeScript transpile hook returned a non-object value",
            );
        }
    };

    let Some(code) = crate::v8util::get_object_string(scope, object, "code") else {
        return throw_none(scope, "TypeScript transpile hook did not return code");
    };
    let Some(map) = crate::v8util::get_object_string(scope, object, "map") else {
        return throw_none(
            scope,
            "TypeScript transpile hook did not return a source map",
        );
    };
    Some(TranspiledSource { code, map })
}
