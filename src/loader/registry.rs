//! Built-in module registry, embedded source/asset lookup, and dev source overrides.

use std::path::{Component, Path, PathBuf};

use crate::{
    async_context, async_runtime_module, encoding, ffi, inspector_module, platform, profiler,
    realm, state::get_state, typescript_format,
};

use super::compile::{compile_builtin_module, register_source_map_from_json};
use super::hooks::loader_hooks_module;
use super::throw_none;

/// Builtins built to be exposed to a less privileged Realm. Only these may back
/// a Facade body or be the target of a child Realm's Remap past a parent block:
/// they confer no host authority beyond what the importing Realm already has.
pub const GUEST_BUILTIN_PREFIX: &str = "internal:guest/";

pub(super) enum BuiltinKind {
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

pub(super) type BuiltinEntry = (&'static str, BuiltinKind);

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

pub(super) static EXPLICIT_BUILTINS: &[BuiltinEntry] = &[
    // Synthetic Rust modules
    (
        "internal:broadcast",
        BuiltinKind::Synthetic(realm::broadcast::create_module),
    ),
    (
        "internal:encoding-native",
        BuiltinKind::Synthetic(encoding::create_module),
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
pub(super) static SOURCE_BUILTINS: &[BuiltinEntry] =
    include!(concat!(env!("OUT_DIR"), "/builtin_sources.rs"));

include!(concat!(env!("OUT_DIR"), "/builtin_assets.rs"));

pub(super) fn all_builtins() -> impl Iterator<Item = &'static BuiltinEntry> {
    EXPLICIT_BUILTINS.iter().chain(SOURCE_BUILTINS.iter())
}

pub(super) fn find_builtin(spec: &str) -> Option<&'static BuiltinEntry> {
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
pub(super) fn builtin_source_path(spec: &str) -> Option<&'static str> {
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

/// The I/O families with a registered fail-closed `internal:guest/io/*` builtin.
pub(crate) fn guest_io_families() -> Vec<&'static str> {
    all_builtins()
        .filter_map(|(spec, _)| spec.strip_prefix("internal:guest/io/"))
        .collect()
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

/// Virtual source path → specifier lookup (inverse of `builtin_source_path`),
/// built once at startup for O(1) relative builtin import resolution.
fn builtin_specifier_for_path(path: &str) -> Option<&'static str> {
    use std::sync::OnceLock;
    static MAP: OnceLock<std::collections::HashMap<&'static str, &'static str>> = OnceLock::new();
    let map = MAP.get_or_init(|| {
        let mut m = std::collections::HashMap::new();
        for (specifier, kind) in all_builtins() {
            if let BuiltinKind::Source { path, .. } = kind {
                // Preserve first-match semantics of scanning `all_builtins()`.
                m.entry(*path).or_insert(*specifier);
            }
        }
        m
    });
    map.get(path).copied()
}

pub(super) fn resolve_builtin_relative(
    referrer_spec: &str,
    specifier: &str,
) -> Option<&'static str> {
    if !specifier.starts_with("./") && !specifier.starts_with("../") {
        return None;
    }
    let referrer_path = builtin_source_path(referrer_spec)?;
    let mut base = PathBuf::from(referrer_path);
    base.pop();
    let resolved = normalize_builtin_path(&base.join(strip_builtin_extension(specifier)));
    builtin_specifier_for_path(resolved.as_str())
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

pub(super) fn load_builtin_source_override<'s>(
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
            return throw_none(
                scope,
                &format!("TypeScript error in {}: {message}", mts_path.display()),
            );
        }
    };
    let source_map_url = register_source_map_from_json(scope, spec, &stripped.map);
    compile_builtin_module(scope, &stripped.code, spec, source_map_url.as_deref())
}
