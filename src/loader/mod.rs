//! V8 module loader — builtin registry, specifier & authority resolution,
//! compilation & source maps, and host / `internal:loader-hooks` callbacks.

mod compile;
mod hooks;
mod registry;
mod resolve;

#[cfg(test)]
mod tests;

pub use compile::{
    compile_builtin_module, compile_module_with_authority, register_as_builtin,
    register_embedded_source_map,
};
#[allow(unused_imports)]
pub use compile::{compile_source_module, register_source_map, register_source_map_from_json};
pub(crate) use hooks::import_unattributed_user;
#[allow(unused_imports)]
pub use hooks::loader_hooks_module;
pub use hooks::{dynamic_import_callback, init_import_meta_callback, resolve_module_callback};
#[allow(unused_imports)]
pub use registry::GUEST_BUILTIN_PREFIX;
pub(crate) use registry::guest_io_families;
pub(crate) use resolve::module_identity;

/// Throw `message` as a JS `Error` and return `None`.
pub(super) fn throw_none<'s, T>(scope: &mut v8::PinScope<'s, '_>, message: &str) -> Option<T> {
    crate::v8util::throw_error(scope, message);
    None
}
