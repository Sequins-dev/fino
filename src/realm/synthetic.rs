//! Unified synthetic-module source generation and runtime installation.
//!
//! Two modes share the same Rust substrate:
//!
//! - `SyntheticMode::Direct` — same-realm `SyntheticModule`: each export is bound
//!   once at evaluation time by calling `__direct(specifier, name)` from
//!   `internal:synthetic-direct`. No transport, no RPC.
//!
//! - `SyntheticMode::Rpc` — cross-realm Facade: each export becomes an RPC stub
//!   `(...args) => __rpc(specifier, name, args)` via `internal:parent-rpc`.
//!   Streams and sinks are also supported.
//!
//! The `internal:synthetic-install` Rust module (exposed here) provides the
//! privileged primitive that `fino:module` calls to install/uninstall Direct
//! modules into the current realm's builtin cache.

use ::v8;

use crate::state::{
    ImportDirective, ImportPattern, ImportRule, SyntheticMode, SyntheticSpec, get_state,
};
use crate::v8util;

// ---------------------------------------------------------------------------
// Source generation
// ---------------------------------------------------------------------------

/// Import authority for a generated or custom synthetic body: exactly the
/// runtime module its stubs are built on, never general builtin authority.
pub fn stub_authority(spec: &SyntheticSpec) -> crate::state::ImportAuthority {
    match spec.mode {
        SyntheticMode::Direct => crate::state::ImportAuthority::SyntheticDirect,
        SyntheticMode::Rpc => crate::state::ImportAuthority::FacadeRpc,
    }
}

/// Generate the JS source for a synthetic stub module.
pub fn create_module_source(spec: &SyntheticSpec) -> String {
    match spec.mode {
        SyntheticMode::Direct => create_direct_source(spec),
        SyntheticMode::Rpc => create_rpc_source(spec),
    }
}

fn json_str(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| format!("\"{}\"", s))
}

/// Emit one export whose value is `value`. Names are arbitrary strings, so
/// each is bound to a generated local and exported under a quoted name;
/// `"default"` becomes the default export.
fn push_export(lines: &mut Vec<String>, index: usize, name: &str, value: String) {
    lines.push(format!(
        "const __e{index} = {value};\nexport {{ __e{index} as {} }};",
        json_str(name)
    ));
}

fn create_direct_source(spec: &SyntheticSpec) -> String {
    let spec_json = json_str(&spec.specifier);
    let mut lines = vec![
        "import { __direct } from 'internal:synthetic-direct';".to_string(),
        format!("const __s = {spec_json};"),
    ];
    for (index, name) in spec.exports.iter().enumerate() {
        push_export(
            &mut lines,
            index,
            name,
            format!("__direct(__s, {})", json_str(name)),
        );
    }
    lines.join("\n")
}

fn create_rpc_source(spec: &SyntheticSpec) -> String {
    if let Some(source) = &spec.source {
        return source.clone();
    }
    let spec_json = json_str(&spec.specifier);
    let has_streams = !spec.streams.is_empty();
    let has_sinks = !spec.sinks.is_empty();

    let import_line = match (has_streams, has_sinks) {
        (true, true) => {
            "import { call as __rpc, callStream as __rpcStream, callSink as __rpcSink } from 'internal:parent-rpc';"
        }
        (true, false) => {
            "import { call as __rpc, callStream as __rpcStream } from 'internal:parent-rpc';"
        }
        (false, true) => {
            "import { call as __rpc, callSink as __rpcSink } from 'internal:parent-rpc';"
        }
        (false, false) => "import { call as __rpc } from 'internal:parent-rpc';",
    };

    let mut lines = vec![import_line.to_string(), format!("const __s = {spec_json};")];
    let kinds = [
        ("__rpc", &spec.exports),
        ("__rpcStream", &spec.streams),
        ("__rpcSink", &spec.sinks),
    ];
    let mut index = 0;
    for (call, names) in kinds {
        for name in names {
            let value = format!("(...args) => {call}(__s, {}, args)", json_str(name));
            push_export(&mut lines, index, name, value);
            index += 1;
        }
    }
    lines.join("\n")
}

// ---------------------------------------------------------------------------
// Install / uninstall (Direct mode only — called by internal:synthetic-install)
// ---------------------------------------------------------------------------

/// Whether `specifier` begins with a URI scheme such as `fino:` or `app:`.
fn has_scheme(specifier: &str) -> bool {
    let Some((scheme, _)) = specifier.split_once(':') else {
        return false;
    };
    let mut chars = scheme.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphabetic())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
}

/// Whether `specifier` reads as a filesystem path or a builtin's internal
/// source path (`internal/bootstrap.mjs`) rather than a bare module name.
fn is_path_like(specifier: &str) -> bool {
    specifier.starts_with('/')
        || specifier.starts_with("./")
        || specifier.starts_with("../")
        || specifier == "."
        || specifier == ".."
        || specifier.starts_with("internal/")
}

/// Install a same-Realm synthetic module. Scheme-prefixed and path-like names
/// are refused so an installed module can never stand in for a builtin, a
/// file, or a remote resource.
pub fn install_synthetic_module(
    scope: &mut v8::PinScope,
    spec: &SyntheticSpec,
) -> Result<(), String> {
    if spec.specifier.is_empty() || has_scheme(&spec.specifier) {
        return Err(format!(
            "SyntheticModule specifier '{}' must not use a URI scheme",
            spec.specifier
        ));
    }
    if is_path_like(&spec.specifier) {
        return Err(format!(
            "SyntheticModule specifier '{}' must be a bare name, not a path",
            spec.specifier
        ));
    }
    let state_rc = get_state(scope);

    if state_rc
        .borrow()
        .builtin_cache
        .contains_key(&spec.specifier)
    {
        return Err(format!(
            "SyntheticModule already installed: {}",
            spec.specifier
        ));
    }

    let code = create_module_source(spec);
    let module = crate::loader::compile_module_with_authority(
        scope,
        &code,
        &spec.specifier,
        None,
        stub_authority(spec),
    )
    .ok_or_else(|| format!("Failed to compile synthetic module: {}", spec.specifier))?;

    if let Some(id) = module.script_id() {
        state_rc
            .borrow_mut()
            .builtin_specifiers
            .insert(id, spec.specifier.clone());
    }

    let global = v8::Global::new(scope, module);
    state_rc
        .borrow_mut()
        .builtin_cache
        .insert(spec.specifier.clone(), global);

    state_rc.borrow_mut().import_rules.push(ImportRule {
        from: None,
        pattern: ImportPattern::Exact(spec.specifier.clone()),
        directive: ImportDirective::Installed {
            specifier: spec.specifier.clone(),
        },
    });

    Ok(())
}

/// Remove a module `install_synthetic_module` installed in this Realm, and
/// nothing else: an `Installed` rule inherited from a parent Realm has no
/// module here and stays in force.
pub fn uninstall_synthetic_module(scope: &mut v8::PinScope, specifier: &str) -> Result<(), String> {
    let state_rc = get_state(scope);
    let not_installed = || format!("SyntheticModule not installed in this Realm: {specifier}");
    let cached = state_rc
        .borrow()
        .builtin_cache
        .get(specifier)
        .map(|global| v8::Local::new(scope, global));
    let script_id = cached
        .and_then(|module| module.script_id())
        .ok_or_else(not_installed)?;
    let mut st = state_rc.borrow_mut();
    if st.module_authority.get(&script_id) != Some(&crate::state::ImportAuthority::SyntheticDirect)
    {
        return Err(not_installed());
    }
    let index = st
        .import_rules
        .iter()
        .rposition(|rule| matches!(&rule.directive, ImportDirective::Installed { specifier: s } if s == specifier))
        .ok_or_else(not_installed)?;
    if index < st.entry_policy.inherited_rules {
        return Err(not_installed());
    }
    st.import_rules.remove(index);
    st.builtin_cache.remove(specifier);
    st.builtin_specifiers.remove(&script_id);
    st.module_authority.remove(&script_id);
    Ok(())
}

// ---------------------------------------------------------------------------
// internal:synthetic-install — privileged Rust-backed module
// ---------------------------------------------------------------------------

pub fn create_install_module<'s>(scope: &mut v8::PinScope<'s, '_>) -> v8::Local<'s, v8::Module> {
    let names: Vec<v8::Local<v8::String>> =
        ["_installSyntheticModule", "_uninstallSyntheticModule"]
            .iter()
            .map(|n| v8::String::new(scope, n).unwrap())
            .collect();
    let mod_name = v8::String::new(scope, "internal:synthetic-install").unwrap();
    v8::Module::create_synthetic_module(scope, mod_name, &names, install_module_eval)
}

fn install_module_eval<'a>(
    context: v8::Local<'a, v8::Context>,
    module: v8::Local<'a, v8::Module>,
) -> Option<v8::Local<'a, v8::Value>> {
    v8::callback_scope!(unsafe let scope, context);

    crate::set_fn!(scope, module, "_installSyntheticModule", js_install);
    crate::set_fn!(scope, module, "_uninstallSyntheticModule", js_uninstall);

    Some(v8::undefined(scope).into())
}

/// `_installSyntheticModule(specifier: string, exports: string[]): void`
fn js_install(scope: &mut v8::PinScope, args: v8::FunctionCallbackArguments, _rv: v8::ReturnValue) {
    let spec_val = args.get(0);
    let exports_val = args.get(1);

    let specifier = match spec_val.to_string(scope) {
        Some(s) => s.to_rust_string_lossy(scope),
        None => return,
    };

    let exports_arr = match v8::Local::<v8::Array>::try_from(exports_val) {
        Ok(a) => a,
        Err(_) => {
            v8util::throw_error(
                scope,
                "_installSyntheticModule: second argument must be an Array",
            );
            return;
        }
    };

    let mut exports = Vec::with_capacity(exports_arr.length() as usize);
    for i in 0..exports_arr.length() {
        let Some(item) = exports_arr.get_index(scope, i) else {
            return;
        };
        let Some(name) = item.to_string(scope) else {
            return;
        };
        exports.push(name.to_rust_string_lossy(scope));
    }

    let spec = SyntheticSpec {
        specifier,
        exports,
        streams: vec![],
        sinks: vec![],
        source: None,
        module: None,
        mode: SyntheticMode::Direct,
    };

    if let Err(e) = install_synthetic_module(scope, &spec) {
        v8util::throw_error(scope, &e);
    }
}

/// `_uninstallSyntheticModule(specifier: string): void`
fn js_uninstall(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let spec_val = args.get(0);
    let specifier = match spec_val.to_string(scope) {
        Some(s) => s.to_rust_string_lossy(scope),
        None => return,
    };

    if let Err(e) = uninstall_synthetic_module(scope, &specifier) {
        v8util::throw_error(scope, &e);
    }
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{SyntheticMode, SyntheticSpec};

    fn rpc_spec(
        specifier: &str,
        exports: &[&str],
        streams: &[&str],
        sinks: &[&str],
    ) -> SyntheticSpec {
        SyntheticSpec {
            specifier: specifier.to_string(),
            exports: exports.iter().map(|s| s.to_string()).collect(),
            streams: streams.iter().map(|s| s.to_string()).collect(),
            sinks: sinks.iter().map(|s| s.to_string()).collect(),
            source: None,
            module: None,
            mode: SyntheticMode::Rpc,
        }
    }

    fn direct_spec(specifier: &str, exports: &[&str]) -> SyntheticSpec {
        SyntheticSpec {
            specifier: specifier.to_string(),
            exports: exports.iter().map(|s| s.to_string()).collect(),
            streams: vec![],
            sinks: vec![],
            source: None,
            module: None,
            mode: SyntheticMode::Direct,
        }
    }

    #[test]
    fn rpc_no_exports_emits_only_header() {
        let spec = rpc_spec("fino:empty", &[], &[], &[]);
        let src = create_module_source(&spec);
        assert!(src.contains("import { call as __rpc } from 'internal:parent-rpc';"));
        assert!(!src.contains("callStream"));
        assert!(src.contains(r#"const __s = "fino:empty";"#));
        assert!(!src.contains("export"));
    }

    #[test]
    fn rpc_custom_source_is_used_verbatim() {
        let mut spec = rpc_spec("app:clock", &[], &[], &[]);
        let source = "import { call } from 'internal:parent-rpc';\nexport class Clock {}";
        spec.source = Some(source.to_string());
        let src = create_module_source(&spec);
        assert_eq!(src, source);
    }

    #[test]
    fn rpc_single_export_generates_forwarding_function() {
        let spec = rpc_spec("fino:file", &["readFile"], &[], &[]);
        let src = create_module_source(&spec);
        assert!(src.contains(r#"const __e0 = (...args) => __rpc(__s, "readFile", args);"#));
        assert!(src.contains(r#"export { __e0 as "readFile" };"#));
        assert!(!src.contains("callStream"));
    }

    #[test]
    fn rpc_streaming_export_uses_call_stream() {
        let spec = rpc_spec("fino:file", &["stat"], &["read"], &[]);
        let src = create_module_source(&spec);
        assert!(src.contains("callStream as __rpcStream"));
        assert!(src.contains(r#"const __e0 = (...args) => __rpc(__s, "stat", args);"#));
        assert!(src.contains(r#"const __e1 = (...args) => __rpcStream(__s, "read", args);"#));
        assert!(src.contains(r#"export { __e1 as "read" };"#));
    }

    #[test]
    fn rpc_sink_export_uses_call_sink() {
        let spec = rpc_spec("fino:file", &["stat"], &[], &["write"]);
        let src = create_module_source(&spec);
        assert!(src.contains("callSink as __rpcSink"));
        assert!(!src.contains("callStream"));
        assert!(src.contains(r#"const __e1 = (...args) => __rpcSink(__s, "write", args);"#));
        assert!(src.contains(r#"export { __e1 as "write" };"#));
    }

    #[test]
    fn rpc_all_three_kinds_emit_correct_imports() {
        let spec = rpc_spec("svc:fs", &["stat"], &["read"], &["write"]);
        let src = create_module_source(&spec);
        assert!(src.contains("callStream as __rpcStream"));
        assert!(src.contains("callSink as __rpcSink"));
    }

    #[test]
    fn rpc_specifier_with_special_chars_is_json_escaped() {
        let spec = rpc_spec(r#"fino:has"quote"#, &["fn"], &[], &[]);
        let src = create_module_source(&spec);
        assert!(src.contains(r#"const __s = "fino:has\"quote";"#));
    }

    #[test]
    fn direct_exports_use_direct_dispatch() {
        let spec = direct_spec("appConfig", &["API_KEY", "PORT"]);
        let src = create_module_source(&spec);
        assert!(src.contains("import { __direct } from 'internal:synthetic-direct';"));
        assert!(src.contains(r#"const __s = "appConfig";"#));
        assert!(src.contains(r#"const __e0 = __direct(__s, "API_KEY");"#));
        assert!(src.contains(r#"export { __e1 as "PORT" };"#));
        assert!(!src.contains("__rpc"));
    }

    #[test]
    fn export_names_cannot_inject_source() {
        let name = "x = 1; import 'internal:io/platform'; export const y";
        for spec in [direct_spec("m", &[name]), rpc_spec("m", &[name], &[], &[])] {
            let src = create_module_source(&spec);
            // The name survives only as a quoted string literal.
            assert!(!src.replace(&json_str(name), "").contains("internal:io"));
            assert!(src.contains(&format!("export {{ __e0 as {} }};", json_str(name))));
        }
    }

    #[test]
    fn default_export_name_is_quoted() {
        let src = create_module_source(&direct_spec("m", &["default"]));
        assert!(src.contains(r#"export { __e0 as "default" };"#));
    }

    #[test]
    fn scheme_detection_matches_uri_schemes() {
        for spec in ["fino:x", "internal:x", "app:x", "a+b.c-d:x", "https://x"] {
            assert!(has_scheme(spec), "{spec}");
        }
        for spec in ["plain", "./rel:x", "/abs:x", "1a:x", ":x", "a b:x"] {
            assert!(!has_scheme(spec), "{spec}");
        }
    }

    #[test]
    fn path_like_specifiers_are_detected() {
        for spec in ["/abs", "./rel", "../up", ".", "internal/bootstrap.mjs"] {
            assert!(is_path_like(spec), "{spec}");
        }
        for spec in ["plain", "my-lib/sub", "internalish"] {
            assert!(!is_path_like(spec), "{spec}");
        }
    }

    #[test]
    fn direct_no_streams_or_sinks() {
        let spec = direct_spec("myMod", &["foo"]);
        let src = create_module_source(&spec);
        assert!(!src.contains("callStream"));
        assert!(!src.contains("callSink"));
    }
}
