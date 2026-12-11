//! V8 `internal:ffi-native` synthetic module.

pub mod call;
pub mod closure;
pub mod fast;
pub mod library;
pub mod pointer;
pub mod types;

use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;

use ::v8;
use libffi::middle::CodePtr;
use smallvec::SmallVec;

use library::{DynLib, FfiSymbol};
use types::{NativeType, StructField, StructFieldKind, StructLayout};

use crate::v8util;
use call::{CallScratch, ffi_call};

pub fn create_module<'s>(scope: &mut v8::PinScope<'s, '_>) -> v8::Local<'s, v8::Module> {
    let export_names: Vec<v8::Local<v8::String>> = [
        "dlopen",
        "ffiFunction",
        "Pointer",
        "FfiCallback",
        "FfiResource",
    ]
    .iter()
    .map(|n| v8::String::new(scope, n).unwrap())
    .collect();
    let name = v8::String::new(scope, "internal:ffi-native").unwrap();
    v8::Module::create_synthetic_module(scope, name, &export_names, ffi_eval)
}

fn ffi_eval<'a>(
    context: v8::Local<'a, v8::Context>,
    module: v8::Local<'a, v8::Module>,
) -> Option<v8::Local<'a, v8::Value>> {
    v8::callback_scope!(unsafe let scope, context);

    crate::set_fn!(scope, module, "dlopen", dlopen_callback);
    crate::set_fn!(scope, module, "ffiFunction", ffi_function_callback);

    let ptr_ns = pointer::namespace(scope);
    let ptr_key = v8::String::new(scope, "Pointer")?;
    module.set_synthetic_module_export(scope, ptr_key, ptr_ns.into())?;

    crate::set_fn!(scope, module, "FfiCallback", ffi_callback_constructor);
    crate::set_fn!(scope, module, "FfiResource", ffi_resource_constructor);

    Some(v8::undefined(scope).into())
}

// ---------------------------------------------------------------------------
// dlopen
// ---------------------------------------------------------------------------

fn dlopen_callback(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let path_val: v8::Local<v8::Value> = args.get(0);
    let defs_val: v8::Local<v8::Value> = args.get(1);

    let lib = if path_val.is_null() {
        DynLib::open_self()
    } else if path_val.is_string() {
        let path_str = path_val
            .to_string(scope)
            .expect("string value should convert to string")
            .to_rust_string_lossy(scope);
        DynLib::open(&path_str)
    } else {
        v8util::throw_error(
            scope,
            "dlopen: expected path string or null as first argument",
        );
        return;
    };

    let lib = match lib {
        Ok(l) => l,
        Err(e) => {
            v8util::throw_error(scope, &format!("dlopen: {e}"));
            return;
        }
    };

    let defs_obj = match v8::Local::<v8::Object>::try_from(defs_val) {
        Ok(o) => o,
        Err(_) => {
            v8util::throw_error(scope, "dlopen: expected object as second argument");
            return;
        }
    };

    let prop_names = match defs_obj
        .get_own_property_names(scope, v8::GetPropertyNamesArgsBuilder::new().build())
    {
        Some(names) => names,
        None => {
            v8util::throw_error(scope, "dlopen: could not read definitions");
            return;
        }
    };

    let lib_rc: Rc<RefCell<Option<Arc<DynLib>>>> = Rc::new(RefCell::new(Some(Arc::new(lib))));
    let symbols_obj = v8::Object::new(scope);
    let pointers_obj = v8::Object::new(scope);
    let n = prop_names.length();

    for i in 0..n {
        let key_val: v8::Local<v8::Value> = match prop_names.get_index(scope, i) {
            Some(v) => v,
            None => continue,
        };
        let key_str = match key_val.to_string(scope) {
            Some(s) => s.to_rust_string_lossy(scope),
            None => continue,
        };

        let def_val = match defs_obj.get(scope, key_val) {
            Some(v) => v,
            None => continue,
        };
        let def_obj = match v8::Local::<v8::Object>::try_from(def_val) {
            Ok(o) => o,
            Err(_) => {
                v8util::throw_error(
                    scope,
                    &format!("dlopen: definition for '{key_str}' must be an object"),
                );
                return;
            }
        };

        // Get the code pointer from the library.
        let code_ptr = {
            let borrow = lib_rc.borrow();
            match borrow.as_ref() {
                Some(lib) => match lib.symbol_ptr(&key_str) {
                    Ok(ptr) => ptr,
                    Err(e) => {
                        v8util::throw_error(scope, &format!("dlopen: symbol '{key_str}': {e}"));
                        return;
                    }
                },
                None => {
                    v8util::throw_error(scope, "dlopen: library already closed");
                    return;
                }
            }
        };

        let sym_fn = match build_symbol_function(
            scope,
            code_ptr,
            def_obj,
            LibOwner::Library(Rc::clone(&lib_rc)),
            &format!("dlopen: '{key_str}'"),
        ) {
            Some(f) => f,
            None => return,
        };

        let name_key = v8::String::new(scope, &key_str).unwrap();
        let ptr_val = pointer::into_js(scope, code_ptr.as_ptr() as *mut std::ffi::c_void);
        pointers_obj.create_data_property(scope, name_key.into(), ptr_val);
        symbols_obj.create_data_property(scope, name_key.into(), sym_fn.into());
    }

    let close_data = Box::new(CloseData {
        lib_rc: Rc::clone(&lib_rc),
    });
    let close_ptr = Box::into_raw(close_data);
    let close_addr = close_ptr as usize;
    crate::async_rt::register_post_dispose_cleanup(Box::new(move || {
        // SAFETY: Runs only after V8 Isolate disposal, when no FunctionTemplate
        // can invoke close_callback again.
        unsafe { drop(Box::from_raw(close_addr as *mut CloseData)) };
    }));
    let close_ext = v8::External::new(scope, close_ptr as *mut std::ffi::c_void);
    let close_tmpl = v8::FunctionTemplate::builder(close_callback)
        .data(close_ext.into())
        .build(scope);
    let close_fn = close_tmpl.get_function(scope).expect("close fn");

    let result_obj = v8::Object::new(scope);
    let sym_key = v8::String::new(scope, "symbols").unwrap();
    let pointers_key = v8::String::new(scope, "pointers").unwrap();
    let close_key = v8::String::new(scope, "close").unwrap();
    result_obj.create_data_property(scope, sym_key.into(), symbols_obj.into());
    result_obj.create_data_property(scope, pointers_key.into(), pointers_obj.into());
    result_obj.create_data_property(scope, close_key.into(), close_fn.into());

    rv.set(result_obj.into());
}

// ---------------------------------------------------------------------------
// Shared symbol construction
// ---------------------------------------------------------------------------

/// Read an own property from `obj`, ignoring inherited prototype properties so
/// `Object.prototype` getters or fields cannot alter FFI descriptors.
fn get_own_prop<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    obj: v8::Local<v8::Object>,
    name: &str,
) -> Option<v8::Local<'s, v8::Value>> {
    let key = v8::String::new(scope, name)?;
    if obj.has_own_property(scope, key.into()) != Some(true) {
        return None;
    }
    obj.get(scope, key.into())
}

/// Read an own element at `index` from `arr`, ignoring inherited
/// `Array.prototype[index]` properties on sparse arrays.
fn get_own_index<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    arr: v8::Local<v8::Array>,
    index: u32,
) -> Option<v8::Local<'s, v8::Value>> {
    let key = v8::String::new(scope, &index.to_string())?;
    if arr.has_own_property(scope, key.into()) != Some(true) {
        return None;
    }
    arr.get_index(scope, index)
}

/// Parse one symbol definition (`{ parameters, result, async?, fast?, variadic? }`)
/// and build the callable JS function bound to `code_ptr`.
///
/// `lib_rc` keeps the providing library loaded for as long as the returned
/// function exists. `ffiFunction` passes a permanently-empty cell because the
/// caller owns the code pointer's lifetime.
///
/// `describe` prefixes thrown errors, e.g. `dlopen: 'strlen'` or `ffiFunction`.
/// Returns `None` after throwing.
fn build_symbol_function<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    code_ptr: CodePtr,
    def_obj: v8::Local<v8::Object>,
    lib_owner: LibOwner,
    describe: &str,
) -> Option<v8::Local<'s, v8::Function>> {
    let params_val =
        get_own_prop(scope, def_obj, "parameters").unwrap_or_else(|| v8::undefined(scope).into());
    let param_types = match parse_type_array(scope, params_val) {
        Ok(t) => t,
        Err(e) => {
            v8util::throw_error(scope, &format!("{describe}.parameters: {e}"));
            return None;
        }
    };

    let result_val =
        get_own_prop(scope, def_obj, "result").unwrap_or_else(|| v8::undefined(scope).into());
    let result_type = match parse_native_type(scope, result_val) {
        Ok(t) => t,
        Err(e) => {
            v8util::throw_error(scope, &format!("{describe}.result: {e}"));
            return None;
        }
    };

    // Parse optional `async: true` flag (own property only).
    let nonblocking = get_own_prop(scope, def_obj, "async")
        .map(|v| v.boolean_value(scope))
        .unwrap_or(false);

    // Parse optional `fast: false` flag (own property only). Some native
    // functions synchronously invoke FFI callbacks back into JS and must use
    // the normal HandleScope path instead of V8 Fast API.
    let fast_enabled = get_own_prop(scope, def_obj, "fast")
        .map(|v| !v.is_boolean() || v.boolean_value(scope))
        .unwrap_or(true);

    // Parse optional `variadic: N` (own property only) — number of fixed named
    // parameters for variadic C functions (e.g. fcntl has 2 fixed params: fd, cmd).
    // Using the correct variadic CIF (ffi_prep_cif_var) is required on
    // ARM64 macOS to pass the trailing arguments with the right ABI.
    let variadic: Option<usize> = get_own_prop(scope, def_obj, "variadic")
        .and_then(|v| {
            if v.is_number() {
                v.integer_value(scope)
            } else {
                None
            }
        })
        .map(|n| n as usize);

    let mut sym = match FfiSymbol::new(
        code_ptr,
        param_types,
        result_type,
        nonblocking,
        fast_enabled,
        variadic,
    ) {
        Ok(s) => s,
        Err(e) => {
            v8util::throw_error(scope, &format!("{describe}: {e}"));
            return None;
        }
    };

    sym.diagnostic_label = describe.to_owned();
    let sym_data = Box::new(SymbolData {
        symbol: sym,
        scratch: RefCell::new(CallScratch::new()),
        lib_owner,
    });

    // Try to build a V8 Fast API overload for this symbol.
    let fast_meta = fast::build_fast_cfunction(&sym_data.symbol);

    let sym_ptr = Box::into_raw(sym_data);
    let sym_addr = sym_ptr as usize;
    crate::async_rt::register_post_dispose_cleanup(Box::new(move || {
        // SAFETY: Runs only after V8 Isolate disposal, when no FunctionTemplate
        // or TurboFan code can reference `SymbolData` again.
        unsafe { drop(Box::from_raw(sym_addr as *mut SymbolData)) };
    }));
    let ext = v8::External::new(scope, sym_ptr as *mut std::ffi::c_void);

    let sym_tmpl = if let Some(meta) = fast_meta {
        // SAFETY: `meta` is moved into the isolate's post-dispose cleanup list
        // immediately below, so its overloads remain valid until after V8
        // Isolate disposal.
        let overloads = unsafe { meta.overloads() };
        crate::async_rt::register_post_dispose_cleanup(Box::new(move || {
            drop(meta);
        }));
        v8::FunctionTemplate::builder(symbol_call_callback)
            .data(ext.into())
            .build_fast(scope, overloads)
    } else {
        v8::FunctionTemplate::builder(symbol_call_callback)
            .data(ext.into())
            .build(scope)
    };
    sym_tmpl.get_function(scope)
}

// ---------------------------------------------------------------------------
// ffiFunction
// ---------------------------------------------------------------------------

/// `ffiFunction(pointer, definition)` — bind a code pointer obtained at runtime.
///
/// `dlopen` can only reach symbols by name. Function pointers handed back by
/// native code — `vkGetInstanceProcAddr` results, C struct callback fields,
/// `FfiCallback.pointer` — have no name to look up, so this is the only way to
/// call them.
///
/// The returned function does not keep anything alive: the caller must retain
/// whatever provides the code (library handle, `FfiCallback`) for as long as the
/// function is callable.
fn ffi_function_callback(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let ptr_val: v8::Local<v8::Value> = args.get(0);
    let def_val: v8::Local<v8::Value> = args.get(1);

    // Accept a BigInt address directly as well as a pointer buffer, since
    // `Pointer.addr` and `usizeBig` returns both yield BigInts.
    let raw = if let Ok(big) = v8::Local::<v8::BigInt>::try_from(ptr_val) {
        let (addr, _) = big.u64_value();
        addr as *mut std::ffi::c_void
    } else {
        match pointer::from_js(scope, ptr_val) {
            Some(p) => p,
            None => return,
        }
    };

    if raw.is_null() {
        v8util::throw_error(scope, "ffiFunction: pointer must not be null");
        return;
    }

    let def_obj = match v8::Local::<v8::Object>::try_from(def_val) {
        Ok(o) => o,
        Err(_) => {
            v8util::throw_error(scope, "ffiFunction: expected object as second argument");
            return;
        }
    };

    let code_ptr = CodePtr::from_ptr(raw);

    if let Some(f) =
        build_symbol_function(scope, code_ptr, def_obj, LibOwner::Unowned, "ffiFunction")
    {
        rv.set(f.into());
    }
}

// ---------------------------------------------------------------------------
// Per-symbol state
// ---------------------------------------------------------------------------

pub(super) enum LibOwner {
    /// `ffiFunction`: caller owns the code pointer's lifetime.
    Unowned,
    /// `dlopen`: shared handle cleared by `lib.close()`.
    Library(Rc<RefCell<Option<Arc<DynLib>>>>),
}

impl LibOwner {
    /// Clone the `Arc<DynLib>` to keep the library mapped across a call, or
    /// fail if a `dlopen`-backed library has already been closed.
    pub(super) fn acquire(&self) -> Result<Option<Arc<DynLib>>, &'static str> {
        match self {
            Self::Unowned => Ok(None),
            Self::Library(slot) => match slot.borrow().as_ref() {
                Some(lib) => Ok(Some(Arc::clone(lib))),
                None => Err("FFI library has been closed"),
            },
        }
    }
}

pub(super) struct SymbolData {
    pub symbol: FfiSymbol,
    pub scratch: RefCell<CallScratch>,
    pub lib_owner: LibOwner,
}

struct CloseData {
    lib_rc: Rc<RefCell<Option<Arc<DynLib>>>>,
}

fn symbol_call_callback<'a>(
    scope: &mut v8::PinScope<'a, '_>,
    args: v8::FunctionCallbackArguments<'a>,
    mut rv: v8::ReturnValue,
) {
    let ext = match v8::Local::<v8::External>::try_from(args.data()) {
        Ok(e) => e,
        Err(_) => return,
    };
    let sym_data = unsafe { &*(ext.value() as *const SymbolData) };
    let lib_guard = match sym_data.lib_owner.acquire() {
        Ok(guard) => guard,
        Err(msg) => {
            v8util::throw_error(scope, msg);
            return;
        }
    };
    let count = args.length() as usize;
    let mut js_args: SmallVec<[v8::Local<v8::Value>; 16]> = SmallVec::with_capacity(count);
    for i in 0..count {
        js_args.push(args.get(i as i32));
    }

    if sym_data.symbol.nonblocking {
        if crate::state::get_state(scope).borrow().sandboxed_thread {
            v8util::throw_error(
                scope,
                "async FFI is unavailable in a sandbox Realm because the process-global blocking pool is outside its thread-local policy",
            );
            return;
        }
        // Async path: offload to blocking pool, pinning `lib_guard` until done.
        if let Some(promise) = call::ffi_call_async(scope, &sym_data.symbol, &js_args, lib_guard) {
            rv.set(promise.into());
        }
    } else {
        // Sync path: hold `lib_guard` across the C call and fall back to a
        // stack-local CallScratch if a synchronous FfiCallback re-enters this
        // same symbol on the current thread.
        let _lib_guard = lib_guard;
        let result = match sym_data.scratch.try_borrow_mut() {
            Ok(mut scratch) => ffi_call(scope, &sym_data.symbol, &js_args, &mut scratch),
            Err(_) => {
                let mut fallback = CallScratch::new();
                ffi_call(scope, &sym_data.symbol, &js_args, &mut fallback)
            }
        };
        if let Some(result) = result {
            rv.set(result);
        }
    }
}

fn close_callback(
    _scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let ext = match v8::Local::<v8::External>::try_from(args.data()) {
        Ok(e) => e,
        Err(_) => return,
    };
    let close_data = unsafe { &*(ext.value() as *const CloseData) };
    // Release the RefMut borrow before dropping the Arc<DynLib> (dlclose).
    let _dropped = close_data.lib_rc.borrow_mut().take();
}

// ---------------------------------------------------------------------------
// FfiCallback
// ---------------------------------------------------------------------------

fn ffi_callback_constructor(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let def_obj = match v8::Local::<v8::Object>::try_from(args.get(0)) {
        Ok(o) => o,
        Err(_) => {
            v8util::throw_error(
                scope,
                "FfiCallback: expected descriptor object as first argument",
            );
            return;
        }
    };

    let params_val =
        get_own_prop(scope, def_obj, "parameters").unwrap_or_else(|| v8::undefined(scope).into());
    let param_types = match parse_type_array(scope, params_val) {
        Ok(t) => t,
        Err(e) => {
            v8util::throw_error(scope, &format!("FfiCallback: parameters: {e}"));
            return;
        }
    };

    let result_val =
        get_own_prop(scope, def_obj, "result").unwrap_or_else(|| v8::undefined(scope).into());
    let result_type = match parse_native_type(scope, result_val) {
        Ok(t) => t,
        Err(e) => {
            v8util::throw_error(scope, &format!("FfiCallback: result: {e}"));
            return;
        }
    };
    if param_types
        .iter()
        .any(|ty| matches!(ty, NativeType::Struct(_)))
        || matches!(result_type, NativeType::Struct(_))
    {
        v8util::throw_error(
            scope,
            "FfiCallback: struct parameters and returns are not supported yet",
        );
        return;
    }

    let func_local = match v8::Local::<v8::Function>::try_from(args.get(1)) {
        Ok(f) => f,
        Err(_) => {
            v8util::throw_error(scope, "FfiCallback: expected function as second argument");
            return;
        }
    };
    let func_global = v8::Global::new(scope, func_local);

    let (handle_ptr, code_ptr) =
        match closure::new_callback(scope, param_types, result_type, func_global) {
            Ok(pair) => pair,
            Err(e) => {
                v8util::throw_error(scope, &format!("FfiCallback: {e}"));
                return;
            }
        };

    let ext = pointer::into_js(scope, handle_ptr.cast());
    let handle_address = handle_ptr as usize;
    register_owner_cell(
        scope,
        ext,
        Box::new(move || {
            let handle = unsafe { Box::from_raw(handle_address as *mut closure::CallbackHandle) };
            if let Some(inner) = &handle.inner {
                inner.revoke();
            }
        }),
    );
    let close_tmpl = v8::FunctionTemplate::builder(ffi_callback_close)
        .data(ext.into())
        .build(scope);
    let close_fn = match close_tmpl.get_function(scope) {
        Some(f) => f,
        None => return,
    };

    let lease_fn = match v8::FunctionTemplate::builder(ffi_callback_lease)
        .data(ext.into())
        .build(scope)
        .get_function(scope)
    {
        Some(f) => f,
        None => return,
    };
    let block_fn = v8::FunctionTemplate::builder(ffi_callback_block)
        .data(ext.into())
        .build(scope)
        .get_function(scope)
        .unwrap();
    let ptr_val = pointer::into_js(scope, code_ptr);
    let result_obj = v8::Object::new(scope);
    let ptr_key = v8::String::new(scope, "pointer").unwrap();
    let close_key = v8::String::new(scope, "close").unwrap();
    result_obj.create_data_property(scope, ptr_key.into(), ptr_val);
    result_obj.create_data_property(scope, close_key.into(), close_fn.into());
    let block_key = v8::String::new(scope, "block").unwrap();
    result_obj.create_data_property(scope, block_key.into(), block_fn.into());
    let lease_key = v8::String::new(scope, "lease").unwrap();
    result_obj.create_data_property(scope, lease_key.into(), lease_fn.into());
    if let Some(dispose_key) = symbol_property(scope, "dispose") {
        result_obj.create_data_property(scope, dispose_key, close_fn.into());
    }

    rv.set(result_obj.into());
}

fn symbol_property<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    name: &str,
) -> Option<v8::Local<'s, v8::Name>> {
    let context = scope.get_current_context();
    let global = context.global(scope);
    let symbol_key = v8::String::new(scope, "Symbol")?;
    let symbol_obj =
        v8::Local::<v8::Object>::try_from(global.get(scope, symbol_key.into())?).ok()?;
    let name_key = v8::String::new(scope, name)?;
    let symbol = symbol_obj.get(scope, name_key.into())?;
    v8::Local::<v8::Symbol>::try_from(symbol)
        .ok()
        .map(Into::into)
}

fn ffi_callback_close(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let raw = owned_pointer(scope, args.data(), true);
    if raw.is_null() {
        return;
    }
    let handle = unsafe { &*raw.cast::<closure::CallbackHandle>() };
    if let Some(inner) = &handle.inner {
        inner.revoke();
        crate::async_rt::js_calls::unregister_callback(handle.id);
        crate::async_rt::with_ffi_contexts(|contexts| {
            contexts.remove(&handle.id);
        });
    }
    release_owner_cell(args.data());
}

fn owned_pointer(
    scope: &mut v8::PinScope,
    value: v8::Local<v8::Value>,
    take: bool,
) -> *mut std::ffi::c_void {
    let pointer = pointer::from_js(scope, value).unwrap_or(std::ptr::null_mut());
    if take {
        if let Ok(buffer) = v8::Local::<v8::ArrayBuffer>::try_from(value) {
            if let Some(data) = buffer.data() {
                unsafe {
                    data.as_ptr().cast::<usize>().write_unaligned(0);
                }
            }
        }
    }
    pointer
}

/// A lease may be released only after its native consumer has stopped using
/// the pointer, including returning from its last invocation.
fn ffi_callback_lease(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let raw = owned_pointer(scope, args.data(), false);
    if raw.is_null() {
        v8util::throw_type_error(scope, "FfiCallback is closed");
        return;
    }
    let handle = unsafe { &*raw.cast::<closure::CallbackHandle>() };
    let Some(inner) = handle.inner.as_ref() else {
        v8util::throw_type_error(scope, "FfiCallback is closed");
        return;
    };
    let lease = std::sync::Arc::into_raw(std::sync::Arc::clone(inner));
    let lease_address = lease as usize;
    let external = pointer::into_js(scope, lease.cast_mut().cast());
    register_owner_cell(
        scope,
        external,
        Box::new(move || unsafe {
            drop(std::sync::Arc::from_raw(
                lease_address as *const closure::FfiCallbackInner,
            ));
        }),
    );
    let close = v8::FunctionTemplate::builder(ffi_callback_lease_close)
        .data(external.into())
        .build(scope)
        .get_function(scope)
        .unwrap();
    let object = v8::Object::new(scope);
    let ptr = pointer::into_js(scope, handle._code_ptr);
    let key = v8::String::new(scope, "pointer").unwrap();
    object.create_data_property(scope, key.into(), ptr);
    let key = v8::String::new(scope, "close").unwrap();
    object.create_data_property(scope, key.into(), close.into());
    if let Some(key) = symbol_property(scope, "dispose") {
        object.create_data_property(scope, key, close.into());
    }
    rv.set(object.into());
}
fn ffi_callback_lease_close(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    owned_pointer(scope, args.data(), true);
    release_owner_cell(args.data());
}

fn register_owner_cell(
    scope: &mut v8::PinScope,
    cell: v8::Local<v8::Value>,
    release: Box<dyn FnOnce() + Send>,
) {
    let cell = v8::Local::<v8::ArrayBuffer>::try_from(cell).unwrap();
    let store = cell.get_backing_store();
    crate::async_rt::register_native_owner(
        cell.data().unwrap().as_ptr() as usize,
        Box::new(move || {
            release();
            drop(store);
        }),
    );
    let _ = scope;
}
fn release_owner_cell(cell: v8::Local<v8::Value>) {
    let cell = v8::Local::<v8::ArrayBuffer>::try_from(cell).unwrap();
    crate::async_rt::release_native_owner(cell.data().unwrap().as_ptr() as usize);
}

fn extract_backing_store_pin(
    scope: &mut v8::PinScope,
    val: v8::Local<v8::Value>,
) -> Option<v8::SharedRef<v8::BackingStore>> {
    if let Ok(ab) = v8::Local::<v8::ArrayBuffer>::try_from(val) {
        return Some(ab.get_backing_store());
    }
    if let Ok(abv) = v8::Local::<v8::ArrayBufferView>::try_from(val) {
        return abv.buffer(scope).map(|ab| ab.get_backing_store());
    }
    None
}

fn ffi_resource_constructor(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let Some(pointer) = pointer::from_js(scope, args.get(0)) else {
        return;
    };
    let Some(destructor) = pointer::from_js(scope, args.get(1)) else {
        return;
    };
    if pointer.is_null() || destructor.is_null() {
        v8util::throw_type_error(scope, "FfiResource pointer and destructor must not be null");
        return;
    }
    let mut pinned_stores: Vec<v8::SharedRef<v8::BackingStore>> = Vec::new();
    let pins_arg = args.get(2);
    if !pins_arg.is_null_or_undefined() {
        if let Ok(arr) = v8::Local::<v8::Array>::try_from(pins_arg) {
            for i in 0..arr.length() {
                let Some(elem) = get_own_index(scope, arr, i) else {
                    v8util::throw_type_error(
                        scope,
                        "FfiResource pins must be ArrayBuffer or ArrayBufferView values",
                    );
                    return;
                };
                let Some(store) = extract_backing_store_pin(scope, elem) else {
                    v8util::throw_type_error(
                        scope,
                        "FfiResource pins must be ArrayBuffer or ArrayBufferView values",
                    );
                    return;
                };
                pinned_stores.push(store);
            }
        } else if let Some(store) = extract_backing_store_pin(scope, pins_arg) {
            pinned_stores.push(store);
        } else {
            v8util::throw_type_error(
                scope,
                "FfiResource pins must be an ArrayBuffer, ArrayBufferView, or array of them",
            );
            return;
        }
    }
    let pointer_address = pointer as usize;
    let destructor_address = destructor as usize;
    let cell = pointer::into_js(scope, pointer);
    register_owner_cell(
        scope,
        cell,
        Box::new(move || {
            let release: unsafe extern "C" fn(*mut std::ffi::c_void) =
                unsafe { std::mem::transmute(destructor_address) };
            unsafe {
                release(pointer_address as *mut std::ffi::c_void);
            }
            drop(pinned_stores);
        }),
    );
    let close = v8::FunctionTemplate::builder(ffi_callback_lease_close)
        .data(cell.into())
        .build(scope)
        .get_function(scope)
        .unwrap();
    let result = v8::Object::new(scope);
    let key = v8::String::new(scope, "pointer").unwrap();
    let pointer = pointer::into_js(scope, pointer);
    result.create_data_property(scope, key.into(), pointer);
    let key = v8::String::new(scope, "close").unwrap();
    result.create_data_property(scope, key.into(), close.into());
    if let Some(key) = symbol_property(scope, "dispose") {
        result.create_data_property(scope, key, close.into());
    }
    rv.set(result.into());
}

fn ffi_callback_block(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (&args, &mut rv);
        v8util::throw_type_error(scope, "Objective-C blocks require macOS");
    }
    #[cfg(target_os = "macos")]
    {
        let raw = owned_pointer(scope, args.data(), false);
        if raw.is_null() {
            v8util::throw_type_error(scope, "FfiCallback is closed");
            return;
        }
        let handle = unsafe { &*raw.cast::<closure::CallbackHandle>() };
        let Some(inner) = handle.inner.as_ref().map(std::sync::Arc::clone) else {
            return;
        };
        // Resource getters can re-enter JS and close the callback. Hold native
        // ownership before reading them so that revocation cannot free `inner`.
        // Validate every descriptor before transferring resource ownership.
        let mut resources = Vec::new();
        if !args.get(0).is_null_or_undefined() {
            let Ok(array) = v8::Local::<v8::Array>::try_from(args.get(0)) else {
                v8util::throw_type_error(scope, "block resources must be an array");
                return;
            };
            for i in 0..array.length() {
                let value =
                    get_own_index(scope, array, i).unwrap_or_else(|| v8::undefined(scope).into());
                let Ok(object) = v8::Local::<v8::Object>::try_from(value) else {
                    v8util::throw_type_error(scope, "block resource must be an object");
                    return;
                };
                let value = get_own_prop(scope, object, "pointer")
                    .unwrap_or_else(|| v8::undefined(scope).into());
                let Some(pointer) = pointer::from_js(scope, value) else {
                    return;
                };
                let value = get_own_prop(scope, object, "release")
                    .unwrap_or_else(|| v8::undefined(scope).into());
                let Some(release) = pointer::from_js(scope, value) else {
                    return;
                };
                if release.is_null() {
                    v8util::throw_type_error(scope, "block resource release must not be null");
                    return;
                }
                resources.push((pointer as usize, release as usize));
            }
        }
        let resources = resources
            .into_iter()
            .map(|(pointer, destructor)| closure::blocks::Resource {
                pointer,
                destructor,
            })
            .collect();
        let block = closure::blocks::create(&inner, resources);
        if block.is_null() {
            v8util::throw_error(scope, "could not allocate Objective-C block");
            return;
        }
        let block_address = block as usize;
        let cell = pointer::into_js(scope, block);
        register_owner_cell(
            scope,
            cell,
            Box::new(move || unsafe {
                closure::blocks::release(block_address as *mut std::ffi::c_void);
            }),
        );
        let close = v8::FunctionTemplate::builder(ffi_callback_block_close)
            .data(cell.into())
            .build(scope)
            .get_function(scope)
            .unwrap();
        let result = v8::Object::new(scope);
        let key = v8::String::new(scope, "pointer").unwrap();
        let pointer = pointer::into_js(scope, block);
        result.create_data_property(scope, key.into(), pointer);
        let key = v8::String::new(scope, "close").unwrap();
        result.create_data_property(scope, key.into(), close.into());
        if let Some(key) = symbol_property(scope, "dispose") {
            result.create_data_property(scope, key, close.into());
        }
        rv.set(result.into());
    }
}
#[cfg(target_os = "macos")]
fn ffi_callback_block_close(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    owned_pointer(scope, args.data(), true);
    release_owner_cell(args.data());
}

// ---------------------------------------------------------------------------
// Type parsing
// ---------------------------------------------------------------------------

fn parse_type_array(
    scope: &mut v8::PinScope,
    val: v8::Local<v8::Value>,
) -> Result<Vec<NativeType>, String> {
    let arr = v8::Local::<v8::Array>::try_from(val).map_err(|_| "expected an array".to_string())?;
    let mut types = Vec::with_capacity(arr.length() as usize);
    for i in 0..arr.length() {
        let elem = get_own_index(scope, arr, i).ok_or_else(|| format!("index {i} is missing"))?;
        types.push(parse_native_type(scope, elem)?);
    }
    Ok(types)
}

fn parse_native_type(
    scope: &mut v8::PinScope,
    val: v8::Local<v8::Value>,
) -> Result<NativeType, String> {
    parse_native_type_depth(scope, val, 0)
}

fn parse_native_type_depth(
    scope: &mut v8::PinScope,
    val: v8::Local<v8::Value>,
    depth: usize,
) -> Result<NativeType, String> {
    if let Some(layout) = struct_layout_from_value(scope, val, depth)? {
        return Ok(NativeType::Struct(layout));
    }
    let s = val
        .to_string(scope)
        .map(|s| s.to_rust_string_lossy(scope))
        .ok_or_else(|| "expected a string type name".to_string())?;
    NativeType::from_str(&s)
}

// ---------------------------------------------------------------------------
// By-value struct layout descriptor (built in TS by `fino:ffi`'s `structType`)
// ---------------------------------------------------------------------------

const MAX_STRUCT_NESTING_DEPTH: usize = 64;

fn struct_layout_from_value(
    scope: &mut v8::PinScope,
    val: v8::Local<v8::Value>,
    depth: usize,
) -> Result<Option<std::sync::Arc<StructLayout>>, String> {
    let Ok(obj) = v8::Local::<v8::Object>::try_from(val) else {
        return Ok(None);
    };
    let Some(desc_val) = get_own_prop(scope, obj, "__finoFfiStructLayout") else {
        return Ok(None);
    };
    if depth >= MAX_STRUCT_NESTING_DEPTH {
        return Err("struct nesting exceeds maximum depth".to_string());
    }
    let desc = v8::Local::<v8::Object>::try_from(desc_val)
        .map_err(|_| "invalid struct descriptor".to_string())?;
    let size = get_usize_prop(scope, desc, "size")?
        .ok_or_else(|| "struct descriptor missing size".to_string())?;
    let fields_val = get_own_prop(scope, desc, "fields")
        .ok_or_else(|| "struct descriptor missing fields".to_string())?;
    let fields_arr = v8::Local::<v8::Array>::try_from(fields_val)
        .map_err(|_| "struct descriptor fields must be an array".to_string())?;
    let mut fields = Vec::with_capacity(fields_arr.length() as usize);
    for i in 0..fields_arr.length() {
        let field_val = get_own_index(scope, fields_arr, i)
            .ok_or_else(|| format!("struct descriptor field {i} is missing"))?;
        let field_obj = v8::Local::<v8::Object>::try_from(field_val)
            .map_err(|_| format!("struct descriptor field {i} must be an object"))?;
        let offset = get_usize_prop(scope, field_obj, "offset")?
            .ok_or_else(|| format!("struct descriptor field {i} missing offset"))?;
        let field_size = get_usize_prop(scope, field_obj, "size")?
            .ok_or_else(|| format!("struct descriptor field {i} missing size"))?;
        let kind_str = get_own_prop(scope, field_obj, "kind")
            .and_then(|v| v.to_string(scope))
            .map(|s| s.to_rust_string_lossy(scope));
        let kind = match kind_str.as_deref() {
            Some("padding") => StructFieldKind::Padding,
            Some("value") => StructFieldKind::Value,
            _ => return Err(format!("struct descriptor field {i} has invalid kind")),
        };
        let ty = if kind == StructFieldKind::Padding {
            NativeType::U8
        } else {
            let ty_val = get_own_prop(scope, field_obj, "type")
                .ok_or_else(|| format!("struct descriptor field {i} missing type"))?;
            let ty = parse_native_type_depth(scope, ty_val, depth + 1)?;
            if matches!(ty, NativeType::Void) {
                return Err("'void' cannot be used as a struct field".to_string());
            }
            ty
        };
        fields.push(StructField {
            ty,
            offset,
            size: field_size,
            kind,
        });
    }
    let layout = StructLayout { fields, size };
    layout.validate()?;
    Ok(Some(Arc::new(layout)))
}

fn get_usize_prop(
    scope: &mut v8::PinScope,
    obj: v8::Local<v8::Object>,
    name: &str,
) -> Result<Option<usize>, String> {
    let val = match get_own_prop(scope, obj, name) {
        Some(v) if !v.is_undefined() && !v.is_null() => v,
        _ => return Ok(None),
    };
    let n = val
        .integer_value(scope)
        .ok_or_else(|| format!("{name} must be an integer"))?;
    if n < 0 {
        return Err(format!("{name} must be non-negative"));
    }
    Ok(Some(n as usize))
}
